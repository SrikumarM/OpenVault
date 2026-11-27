import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { createHash } from "node:crypto";
import { PASSKEY_SIGNIN_SALT } from "@pm/crypto";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { RedisService } from "../src/common/redis.service";
import { ORIGIN, SETUP, createApp, keyMaterial, resetState } from "./helpers";
import { SoftPasskey } from "./soft-passkey";

interface S {
  cookie: string[];
  csrf: string;
  id: string;
}

describe("passkeys as a second factor", () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (s: S) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    send: (m: "post" | "delete", p: string) => http()[m](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const ok = keyMaterial("owner@example.com");
  const login = (extra: object = {}) => post("/auth/login").send({ email: ok.email, authKey: ok.authKey, ...extra });
  async function owner(): Promise<S> {
    await post("/setup").send(ok).expect(201);
    const res = await login().expect(200);
    return { cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, id: res.body.user.id };
  }
  const stepUp = (s: S) => as(s).send("post", "/auth/step-up").send({ authKey: ok.authKey }).expect(204);
  async function register(s: S, device: SoftPasskey, name = "Laptop") {
    const options = (await as(s).send("post", "/auth/passkeys/register/options").expect(200)).body;
    return as(s).send("post", "/auth/passkeys/register/verify").send({ name, response: device.create(options, ORIGIN) });
  }

  beforeAll(async () => {
    app = await createApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  it("registers only after step-up, rejects forged or replayed registrations, and lists the passkey", async () => {
    const s = await owner();
    await as(s).send("post", "/auth/passkeys/register/options").expect(403);
    await stepUp(s);
    const device = new SoftPasskey();
    await register(s, device).then((r) => expect(r.status).toBe(201));
    const list = (await as(s).get("/auth/passkeys").expect(200)).body.passkeys;
    expect(list).toEqual([expect.objectContaining({ name: "Laptop", lastUsedAt: null })]);
    expect(JSON.stringify(list)).not.toContain(device.credentialId.toString("base64url"));

    // the same credential cannot be registered twice (excluded) and a wrong origin is refused
    const options = (await as(s).send("post", "/auth/passkeys/register/options").expect(200)).body;
    expect(options.excludeCredentials).toHaveLength(1);
    const phisher = new SoftPasskey();
    const bad = await as(s).send("post", "/auth/passkeys/register/verify").send({ name: "Evil", response: phisher.create(options, ORIGIN, { origin: "https://evil.example" }) });
    expect(bad.status).toBe(400);
    // the challenge was consumed by the failed attempt
    const again = await as(s).send("post", "/auth/passkeys/register/verify").send({ name: "Second", response: new SoftPasskey().create(options, ORIGIN) });
    expect(again.status).toBe(400);
    expect((await as(s).get("/auth/passkeys").expect(200)).body.passkeys).toHaveLength(1);
  }, 120_000);

  it("requires the passkey at sign-in once one exists, and each assertion works exactly once", async () => {
    const s = await owner();
    await stepUp(s);
    const device = new SoftPasskey();
    await register(s, device).then((r) => expect(r.status).toBe(201));

    const need = await login().expect(401);
    expect(need.body.error.code).toBe("MFA_REQUIRED");
    expect(need.body.error.details.methods).toEqual(["passkey"]);

    // the challenge is only issued to someone who already knows the password
    await post("/auth/passkeys/options").send({ email: ok.email, authKey: keyMaterial("x@example.com").authKey }).expect(401);
    const options = (await post("/auth/passkeys/options").send({ email: ok.email, authKey: ok.authKey }).expect(200)).body;
    expect(options.allowCredentials).toHaveLength(1);

    // a different authenticator cannot answer
    await login({ passkey: new SoftPasskey().get(options, ORIGIN) }).expect(401);
    // the failed attempt consumed the challenge, so ask again
    const options2 = (await post("/auth/passkeys/options").send({ email: ok.email, authKey: ok.authKey }).expect(200)).body;
    const assertion = device.get(options2, ORIGIN);
    await login({ passkey: assertion }).expect(200);
    await login({ passkey: assertion }).expect(401); // replay

    const prisma = app.get(PrismaService);
    const row = await prisma.webAuthnCredential.findFirstOrThrow();
    expect(row.counter).toBe(1);
    expect(row.lastUsedAt).not.toBeNull();
    // the passkey alone never signs in (the account limiter is per five minutes, so reset it for this check)
    const redis = app.get(RedisService).client;
    await redis.del(...(await redis.keys("rl:*")));
    await post("/auth/login").send({ email: ok.email, authKey: keyMaterial("y@example.com").authKey, passkey: assertion }).expect(401);
  }, 120_000);

  it("removal needs step-up, restores password-only sign-in, and is notified and audited", async () => {
    const s = await owner();
    await stepUp(s);
    const device = new SoftPasskey();
    await register(s, device).then((r) => expect(r.status).toBe(201));
    const id = (await as(s).get("/auth/passkeys").expect(200)).body.passkeys[0].id;

    await new Promise((r) => setTimeout(r, 0));
    const prisma = app.get(PrismaService);
    await prisma.session.updateMany({ data: { stepUpAt: null } });
    await as(s).send("delete", `/auth/passkeys/${id}`).expect(403);
    await stepUp(s);
    await as(s).send("delete", `/auth/passkeys/${id}`).expect(204);
    await as(s).send("delete", `/auth/passkeys/${id}`).expect(404);
    await login().expect(200);

    const kinds = (await as(s).get("/notifications").expect(200)).body.notifications.map((n: { kind: string }) => n.kind);
    expect(kinds).toEqual(expect.arrayContaining(["security.passkey_added", "security.passkey_removed"]));
    const actions = (await as(s).get("/audit?action=auth.passkey").expect(200)).body.events.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["auth.passkey_add", "auth.passkey_remove"]));
  }, 120_000);
});

describe("passkey-only sign-in (PRF)", () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const ok = keyMaterial("owner@example.com");
  const prf = { salt: Buffer.alloc(32, 5).toString("base64url"), envelope: Buffer.alloc(80, 9).toString("base64url") };
  interface Sess {
    cookie: string[];
    csrf: string;
  }
  const as = (s: Sess) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    send: (p: string) => http().post(`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });

  async function ownerWithPasskey(device: SoftPasskey, withPrf = true): Promise<Sess> {
    await post("/setup").send(ok).expect(201);
    const res = await post("/auth/login").send({ email: ok.email, authKey: ok.authKey }).expect(200);
    const s = { cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken as string };
    await as(s).send("/auth/step-up").send({ authKey: ok.authKey }).expect(204);
    const options = (await as(s).send("/auth/passkeys/register/options").send({ signIn: withPrf }).expect(200)).body;
    expect(options.authenticatorSelection.userVerification).toBe(withPrf ? "required" : "preferred");
    expect(options.authenticatorSelection.residentKey).toBe(withPrf ? "required" : "discouraged"); // sign-in names no credential
    await as(s).send("/auth/passkeys/register/verify").send({ name: "Phone", response: device.create(options, ORIGIN), ...(withPrf ? { prf } : {}) }).expect(201);
    return s;
  }
  const signInOptions = (email = ok.email) => post("/auth/passkeys/login/options").send({ email }).expect(200);

  beforeAll(async () => {
    app = await createApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  it("signs in with the passkey alone and hands back the envelope only the authenticator can open", async () => {
    const device = new SoftPasskey();
    const s = await ownerWithPasskey(device);
    expect((await as(s).get("/auth/passkeys").expect(200)).body.passkeys[0].signIn).toBe(true);

    const { challengeId, options, prfSalt } = (await signInOptions()).body;
    expect(options.userVerification).toBe("required");
    expect(options.allowCredentials).toEqual([]);
    expect(prfSalt).toBe(PASSKEY_SIGNIN_SALT);
    expect(prfSalt).toBe(createHash("sha256").update("pm/passkey-signin/v2").digest("base64url")); // the API repeats the literal

    const res = await post("/auth/passkeys/login").send({ challengeId, response: device.get(options, ORIGIN) }).expect(200);
    expect(res.body.user.email).toBe(ok.email);
    expect(res.body.keys.wrappedAccountKey).toBeTruthy();
    // this test's salt is not the shared one (like a passkey registered before it), so the reply names it for a second prompt
    expect(res.body.passkey).toEqual({ credentialId: device.credentialId.toString("base64url"), envelope: prf.envelope, salt: prf.salt });
    expect(res.headers["set-cookie"]?.[0]).toContain("HttpOnly");
    await http().get("/api/v1/auth/me").set("Cookie", res.headers["set-cookie"] as unknown as string[]).expect(200);

    const audit = (await as(s).get("/audit?action=auth.login&limit=5").expect(200)).body.events;
    expect(audit[0]).toMatchObject({ outcome: "success", detail: { method: "passkey" } });
  }, 120_000);

  it("refuses replays, other authenticators, missing user verification, and passkeys that cannot sign in", async () => {
    const device = new SoftPasskey();
    await ownerWithPasskey(device);

    const a = (await signInOptions()).body;
    const assertion = device.get(a.options, ORIGIN);
    await post("/auth/passkeys/login").send({ challengeId: a.challengeId, response: assertion }).expect(200);
    await post("/auth/passkeys/login").send({ challengeId: a.challengeId, response: assertion }).expect(401); // replay

    const b = (await signInOptions()).body;
    await post("/auth/passkeys/login").send({ challengeId: b.challengeId, response: new SoftPasskey().get(b.options, ORIGIN) }).expect(401);

    const c = (await signInOptions()).body;
    await post("/auth/passkeys/login").send({ challengeId: c.challengeId, response: device.get(c.options, ORIGIN, { uv: false }) }).expect(401);

    await post("/auth/passkeys/login").send({ challengeId: Buffer.alloc(16, 1).toString("base64url"), response: device.get(c.options, ORIGIN) }).expect(401);
  }, 120_000);

  it("a second-factor-only passkey cannot be used to sign in, and the first answer is the same for every email or none", async () => {
    const device = new SoftPasskey();
    await ownerWithPasskey(device, false);
    const real = (await signInOptions()).body;
    await post("/auth/passkeys/login").send({ challengeId: real.challengeId, response: device.get(real.options, ORIGIN) }).expect(401);

    // apart from the fresh challenge, nothing in the answer depends on who asks
    const same = (b: { challengeId: string; options: { challenge: string } }) => ({ ...b, challengeId: "-", options: { ...b.options, challenge: "-" } });
    const ghost = (await signInOptions("nobody@example.com")).body;
    const none = (await post("/auth/passkeys/login/options").send({}).expect(200)).body;
    const bare = (await post("/auth/passkeys/login/options").expect(200)).body;
    expect(real.options.allowCredentials).toEqual([]);
    for (const other of [ghost, none, bare]) expect(same(other)).toEqual(same(real));
    expect(new Set([real, ghost, none, bare].map((b) => b.challengeId)).size).toBe(4);
  }, 120_000);

  it("removing the passkey removes the ability to sign in with it", async () => {
    const device = new SoftPasskey();
    const s = await ownerWithPasskey(device);
    const id = (await as(s).get("/auth/passkeys").expect(200)).body.passkeys[0].id;
    await as(s).send("/auth/step-up").send({ authKey: ok.authKey }).expect(204);
    await http().delete(`/api/v1/auth/passkeys/${id}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf).expect(204);
    const o = (await signInOptions()).body;
    await post("/auth/passkeys/login").send({ challengeId: o.challengeId, response: device.get(o.options, ORIGIN) }).expect(401);
  }, 120_000);
});
