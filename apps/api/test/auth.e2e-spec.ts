import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { AuditService } from "../src/audit/audit.service";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

describe("setup, login, session", () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const post = (path: string) => http().post(`/api/v1${path}`).set("Origin", ORIGIN).set(SETUP);

  beforeAll(async () => {
    app = await createApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  describe("first-run setup", () => {
    it("reports setup required, then not required after setup", async () => {
      expect((await http().get("/api/v1/setup/status")).body).toEqual({ setupRequired: true });
      await post("/setup").send(keyMaterial("owner@example.com")).expect(201);
      expect((await http().get("/api/v1/setup/status")).body).toEqual({ setupRequired: false });
    });

    it("works exactly once", async () => {
      await post("/setup").send(keyMaterial("owner@example.com")).expect(201);
      const res = await post("/setup").send(keyMaterial("second@example.com")).expect(409);
      expect(res.body.error.code).toBe("SETUP_COMPLETED");
    });

    it("lets only one of many concurrent requests win", async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) => post("/setup").send(keyMaterial(`u${i}@example.com`))),
      );
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(4);
      expect(await app.get(PrismaService).user.count()).toBe(1);
    });

    it("rejects a weak KDF, unknown fields and a foreign origin", async () => {
      const weak = { ...keyMaterial("a@example.com"), kdfParams: { alg: "argon2id", m: 1024, t: 1, p: 1 } };
      expect((await post("/setup").send(weak).expect(400)).body.error.code).toBe("VALIDATION_ERROR");
      await post("/setup").send({ ...keyMaterial("a@example.com"), isAdmin: true }).expect(400);
      await http().post("/api/v1/setup").set(SETUP).set("Origin", "http://evil.example").send(keyMaterial("a@example.com")).expect(403);
      await http().post("/api/v1/setup").set(SETUP).send(keyMaterial("a@example.com")).expect(403);
    });

    it("stores a hash of the auth key, never the key itself", async () => {
      const km = keyMaterial("owner@example.com");
      await post("/setup").send(km).expect(201);
      const user = await app.get(PrismaService).user.findUniqueOrThrow({ where: { email: "owner@example.com" } });
      expect(user.authHash).toMatch(/^\$argon2id\$/);
      expect(user.authHash).not.toContain(km.authKey);
    });
  });

  describe("login", () => {
    const email = "owner@example.com";
    let authKey: string;

    beforeEach(async () => {
      authKey = rnd(32);
      await post("/setup").send(keyMaterial(email, authKey)).expect(201);
    });

    it("returns the same salt for known accounts and a stable fake for unknown ones", async () => {
      const known = (await post("/auth/prelogin").send({ email }).expect(200)).body;
      const unknown1 = (await post("/auth/prelogin").send({ email: "nobody@example.com" }).expect(200)).body;
      const unknown2 = (await post("/auth/prelogin").send({ email: "nobody@example.com" }).expect(200)).body;
      expect(Object.keys(unknown1).sort()).toEqual(Object.keys(known).sort());
      expect(unknown1).toEqual(unknown2);
    });

    it("gives identical errors for wrong password and unknown account", async () => {
      const wrong = await post("/auth/login").send({ email, authKey: rnd(32) }).expect(401);
      const unknown = await post("/auth/login").send({ email: "nobody@example.com", authKey: rnd(32) }).expect(401);
      expect(wrong.body.error.code).toBe("INVALID_CREDENTIALS");
      expect(wrong.body.error.message).toBe(unknown.body.error.message);
    });

    it("sets an HttpOnly session cookie and returns key blobs for client-side unlock", async () => {
      const res = await post("/auth/login").send({ email, authKey }).expect(200);
      const cookie = String(res.headers["set-cookie"]);
      expect(cookie).toMatch(/pm_session=/);
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(res.body.keys.wrappedAccountKey).toBeTruthy();
      expect(JSON.stringify(res.body)).not.toContain("authHash");
    });

    it("requires a session for /me and the CSRF token for logout", async () => {
      await http().get("/api/v1/auth/me").expect(401);
      const login = await post("/auth/login").send({ email, authKey }).expect(200);
      const cookie = login.headers["set-cookie"] as unknown as string[];
      const csrf = login.body.csrfToken as string;

      const me = await http().get("/api/v1/auth/me").set("Cookie", cookie).expect(200);
      expect(me.body.csrfToken).toBe(csrf); // lets the client recover the token after a page reload
      const keys = await http().get("/api/v1/auth/keys").set("Cookie", cookie).expect(200);
      expect(keys.body.wrappedAccountKey).toBeTruthy();
      expect(keys.body.kdfParams).toBeTruthy();
      expect(JSON.stringify(keys.body)).not.toMatch(/authHash|recoveryAuthHash/);
      await http().get("/api/v1/auth/keys").expect(401);
      await post("/auth/logout").set("Cookie", cookie).expect(403); // no CSRF token
      await post("/auth/logout").set("Cookie", cookie).set("x-csrf-token", rnd(32)).expect(403);
      await post("/auth/logout").set("Cookie", cookie).set("x-csrf-token", csrf).expect(204);
      await http().get("/api/v1/auth/me").set("Cookie", cookie).expect(401);
    });

    it("rate limits repeated failures on one account", async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) {
        statuses.push((await post("/auth/login").send({ email, authKey: rnd(32) })).status);
      }
      expect(statuses.slice(0, 8).every((s) => s === 401)).toBe(true);
      expect(statuses.slice(8)).toEqual([429, 429]);
      // Even the correct key is blocked while limited.
      await post("/auth/login").send({ email, authKey }).expect(429);
    });
  });

  describe("audit chain", () => {
    it("verifies, and detects tampering", async () => {
      await post("/setup").send(keyMaterial("owner@example.com")).expect(201);
      await post("/auth/login").send({ email: "owner@example.com", authKey: rnd(32) }).expect(401);
      const audit = app.get(AuditService);
      expect(await audit.verify()).toBeNull();

      const prisma = app.get(PrismaService);
      expect(await prisma.auditEvent.count()).toBe(2);
      await prisma.auditEvent.updateMany({ where: { seq: 1n }, data: { outcome: "failure" } });
      expect(await audit.verify()).toBe(1n);
    });
  });
});
