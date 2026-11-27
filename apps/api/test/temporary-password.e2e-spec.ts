import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  userId: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

const KDF = { alg: "argon2id", m: 65536, t: 3, p: 1 };
/** What an administrator's browser sends for a temporary password: a login key under a fresh salt, never the password. */
const temporary = (mustChange = true) => ({ kdfSalt: rnd(16), kdfParams: KDF, authKey: rnd(32), mustChange });
/** What the new person's browser sends at first sign-in: their own key material. */
const material = () => {
  const { email: _e, orgNameCt: _o, ...rest } = keyMaterial("x@example.com");
  return rest;
};

/** Creating a user the way cloud consoles do: a temporary password, and a password of their own at first sign-in. */
describe("users created with a temporary password", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    post: (p: string) => http().post(`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code;
  let owner: Session;

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    const km = keyMaterial("owner@example.com");
    await post("/setup").send(km).expect(201);
    const res = await post("/auth/login").send({ email: km.email, authKey: km.authKey }).expect(200);
    owner = { userId: res.body.user.id, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, authKey: km.authKey };
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: ["invite", "admin_created"] } });
  });

  it("the account exists with no keys; the temporary password only leads to setting it up", async () => {
    const temp = temporary();
    const made = await as(owner).post("/users").send({ email: "dana@example.com", temporaryPassword: temp }).expect(201);
    expect(made.body).toMatchObject({ userId: expect.any(String), temporaryPassword: { mustChange: true } });
    expect(made.body.activationToken).toBeUndefined();
    const user = await prisma.user.findUniqueOrThrow({ where: { email: "dana@example.com" } });
    expect(user).toMatchObject({ status: "PENDING_ACTIVATION", authHash: null, wrappedAccountKey: null, publicKey: null });
    const row = (await as(owner).get("/admin/users").expect(200)).body.users.find((u: { email: string }) => u.email === "dana@example.com");
    expect(row.temporaryPassword).toMatchObject({ mustChange: true });

    // sign-in: the temporary password's salt, then a ticket instead of a session
    expect((await post("/auth/prelogin").send({ email: "dana@example.com" }).expect(200)).body.kdfSalt).toBe(temp.kdfSalt);
    expect(code(await post("/auth/login").send({ email: "dana@example.com", authKey: rnd(32) }).expect(401))).toBe("INVALID_CREDENTIALS");
    const step = await post("/auth/login").send({ email: "dana@example.com", authKey: temp.authKey }).expect(403);
    expect(code(step)).toBe("PASSWORD_SETUP_REQUIRED");
    expect(step.headers["set-cookie"]).toBeUndefined();
    const { ticket, mustChange, kdfSalt } = step.body.error.details;
    expect(mustChange).toBe(true);
    expect(kdfSalt).toBe(temp.kdfSalt);

    // a "new" password that is the temporary one again is refused, and the ticket survives the mistake
    const mine = material();
    expect(code(await post("/auth/first-sign-in").send({ ticket, ...mine }).expect(400))).toBe("PASSWORD_CHANGE_REQUIRED");
    expect(code(await post("/auth/first-sign-in").send({ ticket, ...mine, reuseCheck: temp.authKey }).expect(400))).toBe("PASSWORD_REUSED");
    await post("/auth/first-sign-in").send({ ticket, ...mine, reuseCheck: rnd(32) }).expect(200);

    // active, with their own keys; the temporary password and the ticket are gone
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe("ACTIVE");
    expect(await prisma.temporaryPassword.count()).toBe(0);
    expect(code(await post("/auth/first-sign-in").send({ ticket, ...material(), reuseCheck: rnd(32) }).expect(401))).toBe("SETUP_EXPIRED");
    expect(code(await post("/auth/login").send({ email: "dana@example.com", authKey: temp.authKey }).expect(401))).toBe("INVALID_CREDENTIALS");
    await post("/auth/login").send({ email: "dana@example.com", authKey: mine.authKey }).expect(200);
    expect(await prisma.auditEvent.count({ where: { action: "auth.register.activate", actorId: user.id } })).toBe(1);
  });

  it("without the must-change option they may keep it", async () => {
    const temp = temporary(false);
    await as(owner).post("/users").send({ email: "svc@example.com", temporaryPassword: temp }).expect(201);
    const step = await post("/auth/login").send({ email: "svc@example.com", authKey: temp.authKey }).expect(403);
    expect(step.body.error.details.mustChange).toBe(false);
    await post("/auth/first-sign-in").send({ ticket: step.body.error.details.ticket, ...material() }).expect(200);
    expect(await prisma.auditEvent.count({ where: { action: "member.create", detail: { path: ["mustChange"], equals: false } } })).toBe(1);
  });

  it("an expired temporary password looks like any wrong password", async () => {
    const temp = temporary();
    await as(owner).post("/users").send({ email: "late@example.com", temporaryPassword: temp }).expect(201);
    await prisma.temporaryPassword.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await post("/auth/prelogin").send({ email: "late@example.com" }).expect(200)).body.kdfSalt).not.toBe(temp.kdfSalt);
    expect(code(await post("/auth/login").send({ email: "late@example.com", authKey: temp.authKey }).expect(401))).toBe("INVALID_CREDENTIALS");
  });

  it("an administrator can set a new one until the first sign-in, never after", async () => {
    const first = temporary();
    const { userId } = (await as(owner).post("/users").send({ email: "erin@example.com", temporaryPassword: first }).expect(201)).body;
    const second = temporary();
    await as(owner).post(`/admin/users/${userId}/temporary-password`).send(second).expect(200);
    expect(code(await post("/auth/login").send({ email: "erin@example.com", authKey: first.authKey }).expect(401))).toBe("INVALID_CREDENTIALS");
    const step = await post("/auth/login").send({ email: "erin@example.com", authKey: second.authKey }).expect(403);
    await post("/auth/first-sign-in").send({ ticket: step.body.error.details.ticket, ...material(), reuseCheck: rnd(32) }).expect(200);
    expect(code(await as(owner).post(`/admin/users/${userId}/temporary-password`).send(temporary()).expect(409))).toBe("NOT_PENDING");
    expect(await prisma.auditEvent.count({ where: { action: "member.temporary_password" } })).toBe(1);
  });

  it("needs the permission and the registration method, and never carries the password itself", async () => {
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: ["invite"] } });
    expect(code(await as(owner).post("/users").send({ email: "x@example.com", temporaryPassword: temporary() }).expect(403))).toBe("REGISTRATION_DISABLED");
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: ["admin_created"] } });
    expect(code(await as(owner).post("/users").send({ email: "x@example.com", password: "Temp-Password-1" }).expect(400))).toBe("VALIDATION_ERROR");
    // a member without member.invite
    const bob = keyMaterial("bob@example.com");
    const temp = temporary(false);
    await as(owner).post("/users").send({ email: bob.email, temporaryPassword: temp }).expect(201);
    const step = await post("/auth/login").send({ email: bob.email, authKey: temp.authKey }).expect(403);
    const { email: _e, orgNameCt: _o, ...bobKeys } = bob;
    await post("/auth/first-sign-in").send({ ticket: step.body.error.details.ticket, ...bobKeys }).expect(200);
    const res = await post("/auth/login").send({ email: bob.email, authKey: bob.authKey }).expect(200);
    const bobSession = { userId: res.body.user.id, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, authKey: bob.authKey };
    await as(bobSession).post("/users").send({ email: "y@example.com", temporaryPassword: temporary() }).expect(403);
  });
});
