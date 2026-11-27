import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { SettingsService } from "../src/settings/settings.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Login {
  cookie: string[];
  csrf: string;
}

describe("sessions, idle timeout and the auto-lock policy", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());
  const owner = keyMaterial("owner@example.com");

  const as = (c: Login) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", c.cookie),
    send: (m: "post" | "put" | "delete", p: string) => http()[m](`/api/v1${p}`).set("Cookie", c.cookie).set("Origin", ORIGIN).set("x-csrf-token", c.csrf),
  });
  async function login(agent: string, who = owner): Promise<Login> {
    const res = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).set("User-Agent", agent).send({ email: who.email, authKey: who.authKey }).expect(200);
    return { cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken };
  }
  const stepUp = (c: Login) => as(c).send("post", "/auth/step-up").send({ authKey: owner.authKey }).expect(204);

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    await http().post("/api/v1/setup").set("Origin", ORIGIN).set(SETUP).send(owner).expect(201);
  });

  it("lists your own sessions with the device they came from, and marks the current one", async () => {
    const laptop = await login("Mozilla/5.0 (Windows NT 10.0) Chrome/126");
    const phone = await login("Mozilla/5.0 (iPhone) Safari/604");
    const { sessions } = (await as(laptop).get("/auth/sessions").expect(200)).body;
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    expect(sessions.map((s: { userAgent: string }) => s.userAgent).sort()).toEqual(["Mozilla/5.0 (Windows NT 10.0) Chrome/126", "Mozilla/5.0 (iPhone) Safari/604"]);
    expect(sessions[0]).toMatchObject({ ip: expect.any(String), createdAt: expect.any(String), lastSeenAt: expect.any(String) });
    // the phone sees the same two, with itself as current
    const seen = (await as(phone).get("/auth/sessions").expect(200)).body.sessions.find((s: { current: boolean }) => s.current);
    expect(seen.userAgent).toContain("iPhone");
  });

  it("ends one session without touching the others, and refuses someone else's", async () => {
    const laptop = await login("laptop");
    const phone = await login("phone");
    const phoneId = (await as(laptop).get("/auth/sessions").expect(200)).body.sessions.find((s: { userAgent: string }) => s.userAgent === "phone").id;

    expect((await as(laptop).send("delete", `/auth/sessions/${phoneId}`).expect(200)).body).toEqual({ revoked: 1, current: false });
    await as(phone).get("/auth/me").expect(401);
    await as(laptop).get("/auth/me").expect(200);

    // another person's session id looks like it does not exist
    await prisma.user.create({ data: { email: "eve@example.com", status: "ACTIVE", authHash: await hash(rnd(32)) } });
    const eveSession = await prisma.session.create({ data: { userId: (await prisma.user.findUniqueOrThrow({ where: { email: "eve@example.com" } })).id, tokenHash: rnd(20), csrfSecret: rnd(20), expiresAt: new Date(Date.now() + 3600_000) } });
    await as(laptop).send("delete", `/auth/sessions/${eveSession.id}`).expect(404);
    expect((await prisma.session.findUniqueOrThrow({ where: { id: eveSession.id } })).revokedAt).toBeNull();
    expect(await prisma.auditEvent.count({ where: { action: "session.revoke" } })).toBe(1);
  });

  it("ending the current session signs you out here too", async () => {
    const laptop = await login("laptop");
    const id = (await as(laptop).get("/auth/sessions").expect(200)).body.sessions[0].id;
    const res = await as(laptop).send("delete", `/auth/sessions/${id}`).expect(200);
    expect(res.body.current).toBe(true);
    expect(String(res.headers["set-cookie"])).toMatch(/pm_session=;/);
    await as(laptop).get("/auth/me").expect(401);
  });

  it("ending all the others needs a fresh password confirmation and keeps this session", async () => {
    const laptop = await login("laptop");
    const phone = await login("phone");
    const tablet = await login("tablet");

    const refused = await as(laptop).send("post", "/auth/sessions/revoke-others").expect(403);
    expect(refused.body.error.code).toBe("STEP_UP_REQUIRED");
    await as(phone).get("/auth/me").expect(200);

    await stepUp(laptop);
    expect((await as(laptop).send("post", "/auth/sessions/revoke-others").expect(200)).body).toEqual({ revoked: 2 });
    await as(phone).get("/auth/me").expect(401);
    await as(tablet).get("/auth/me").expect(401);
    await as(laptop).get("/auth/me").expect(200);
    const audit = await prisma.auditEvent.findFirst({ where: { action: "session.revoke_all" } });
    expect(audit?.detail).toMatchObject({ revoked: 2 });
  });

  it("a session nobody has used for the idle period is ended; use keeps it alive", async () => {
    const laptop = await login("laptop");
    const row = async () => prisma.session.findFirstOrThrow({ where: { userAgent: "laptop" } });
    const ago = (ms: number) => new Date(Date.now() - ms);

    // used 5 minutes ago: still fine, and the visit is recorded
    await prisma.session.update({ where: { id: (await row()).id }, data: { lastSeenAt: ago(5 * 60_000) } });
    await as(laptop).get("/auth/me").expect(200);
    expect(Date.now() - (await row()).lastSeenAt.getTime()).toBeLessThan(10_000);

    // idle for more than the 60 minute default: gone, and it stays gone
    await prisma.session.update({ where: { id: (await row()).id }, data: { lastSeenAt: ago(61 * 60_000) } });
    await as(laptop).get("/auth/me").expect(401);
    expect((await row()).revokedAt).not.toBeNull();
    await as(laptop).get("/auth/me").expect(401);
  });

  it("anyone can read the auto-lock limit, only an administrator who just confirmed can change it", async () => {
    const admin = await login("admin");
    expect((await as(admin).get("/policy").expect(200)).body).toEqual({ maxIdleLockMinutes: null, backgroundLockMinutes: null });

    // an ordinary account (no organization role) cannot change it
    const mk = keyMaterial("member@example.com");
    await prisma.user.create({ data: { email: mk.email, status: "ACTIVE", authHash: await hash(mk.authKey) } });
    const member = await login("member", mk);
    expect((await as(member).get("/policy").expect(200)).body).toEqual({ maxIdleLockMinutes: null, backgroundLockMinutes: null });
    const denied = await as(member).send("put", "/settings/security").send({ maxIdleLockMinutes: 15 });
    expect([403, 404]).toContain(denied.status);

    // the owner needs step-up
    expect((await as(admin).send("put", "/settings/security").send({ maxIdleLockMinutes: 15 }).expect(403)).body.error.code).toBe("STEP_UP_REQUIRED");
    await stepUp(admin);
    await as(admin).send("put", "/settings/security").send({ maxIdleLockMinutes: 0 }).expect(400);
    await as(admin).send("put", "/settings/security").send({ maxIdleLockMinutes: 99999 }).expect(400);
    await as(admin).send("put", "/settings/security").send({ maxIdleLockMinutes: 15 }).expect(200);
    expect((await as(member).get("/policy").expect(200)).body).toEqual({ maxIdleLockMinutes: 15, backgroundLockMinutes: null });
    expect((await prisma.auditEvent.findFirst({ where: { action: "settings.security.update" } }))?.detail).toMatchObject({ maxIdleLockMinutes: 15 });

    await as(admin).send("put", "/settings/security").send({ maxIdleLockMinutes: null }).expect(200);
    expect((await as(member).get("/policy").expect(200)).body).toEqual({ maxIdleLockMinutes: null, backgroundLockMinutes: null });
    // the organization's background lock applies to everyone (ADR-015)
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { settings: { "security.background_lock_minutes": 10 } } });
    app.get(SettingsService).invalidate();
    expect((await as(member).get("/policy").expect(200)).body).toEqual({ maxIdleLockMinutes: null, backgroundLockMinutes: 10 });
  });
});
