import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  userId: string;
  email: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

describe("administration: users", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orgId: string;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);

  async function login(email: string, authKey: string): Promise<Session> {
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { userId: res.body.user.id, email, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, authKey };
  }
  const as = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    write: (method: "post" | "put" | "delete", p: string) => http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const confirm = (s: Session) => as(s).write("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);
  async function member(email: string, roleKey?: string): Promise<Session> {
    const authKey = rnd(32);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey) } });
    const m = await prisma.membership.create({ data: { orgId, userId: user.id } });
    if (roleKey) {
      const role = await prisma.role.findFirstOrThrow({ where: { orgId, key: roleKey } });
      await prisma.memberRole.create({ data: { membershipId: m.id, roleId: role.id } });
    }
    return login(email, authKey);
  }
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
    owner = await login(km.email, km.authKey);
    orgId = (await prisma.organization.findFirstOrThrow()).id;
  });

  it("lists everyone with their sign-in status; people without member.read get 403", async () => {
    const bob = await member("bob@example.com");
    await prisma.user.update({ where: { id: bob.userId }, data: { totpEnabledAt: new Date(), backupCodeHashes: ["a", "b"] } });
    const { users } = (await as(owner).get("/admin/users").expect(200)).body;
    expect(users.map((u: { email: string }) => u.email)).toEqual(["owner@example.com", "bob@example.com"]);
    expect(users[0]).toMatchObject({ owner: true, you: true, status: "ACTIVE" });
    expect(users[1]).toMatchObject({ owner: false, you: false, status: "ACTIVE", mfa: { totp: true, backupCodesLeft: 2, passkeys: 0 }, sessions: 1, escrowEnrolled: false });
    expect(users[1].lastSignInAt).toBeTruthy();
    await as(bob).get("/admin/users").expect(403);
  });

  it("resetting two-step verification needs a fresh password, signs the person out and tells them", async () => {
    const bob = await member("bob@example.com");
    await prisma.user.update({ where: { id: bob.userId }, data: { totpEnabledAt: new Date(), totpSecretEnc: Buffer.from(rnd(40), "base64url"), backupCodeHashes: ["x"] } });
    expect(code(await as(owner).write("post", `/admin/users/${bob.userId}/mfa/reset`).expect(403))).toBe("STEP_UP_REQUIRED");
    await confirm(owner);
    await as(owner).write("post", `/admin/users/${bob.userId}/mfa/reset`).expect(204);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: bob.userId } });
    expect(u.totpEnabledAt).toBeNull();
    expect(u.totpSecretEnc).toBeNull();
    await as(bob).get("/auth/me").expect(401);
    expect(await prisma.notification.count({ where: { userId: bob.userId, kind: "security.mfa_reset_by_admin" } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { action: "member.mfa_reset" } })).toBe(1);
    // not on yourself
    expect(code(await as(owner).write("post", `/admin/users/${owner.userId}/mfa/reset`).expect(400))).toBe("NOT_SELF");
  });

  it("passkeys can be removed, and people can be signed out everywhere", async () => {
    const bob = await member("bob@example.com");
    await prisma.webAuthnCredential.create({ data: { userId: bob.userId, credentialId: rnd(16), publicKey: Buffer.from(rnd(32), "base64url"), name: "Laptop" } });
    await confirm(owner);
    expect((await as(owner).write("post", `/admin/users/${bob.userId}/passkeys/reset`).expect(200)).body).toEqual({ removed: 1 });
    expect(await prisma.webAuthnCredential.count({ where: { userId: bob.userId } })).toBe(0);

    const again = await login(bob.email, bob.authKey);
    expect((await as(owner).write("post", `/admin/users/${bob.userId}/sessions/revoke`).expect(200)).body.revoked).toBeGreaterThanOrEqual(1);
    await as(again).get("/auth/me").expect(401);
  });

  it("an administrator who is not an owner cannot touch an owner", async () => {
    const admin = await member("admin@example.com", "admin");
    await confirm(admin);
    expect(code(await as(admin).write("post", `/admin/users/${owner.userId}/mfa/reset`).expect(403))).toBe("OWNER_PROTECTED");
    const bob = await member("bob@example.com");
    await as(admin).write("post", `/admin/users/${bob.userId}/sessions/revoke`).expect(200);
  });

  it("a suspended person cannot sign in (told so only after the right password) until reactivated", async () => {
    const bob = await member("bob@example.com");
    await confirm(owner);
    await as(owner).write("post", `/admin/users/${bob.userId}/suspend`).expect(204);
    await as(bob).get("/auth/me").expect(401);
    expect(code(await post("/auth/login").send({ email: bob.email, authKey: bob.authKey }).expect(403))).toBe("ACCOUNT_SUSPENDED");
    expect(code(await post("/auth/login").send({ email: bob.email, authKey: rnd(32) }).expect(401))).toBe("INVALID_CREDENTIALS");
    expect((await as(owner).get("/admin/users").expect(200)).body.users[1].status).toBe("SUSPENDED");
    expect(code(await as(owner).write("post", `/admin/users/${owner.userId}/suspend`).expect(400))).toBe("NOT_SELF");

    await as(owner).write("post", `/admin/users/${bob.userId}/reactivate`).expect(204);
    await login(bob.email, bob.authKey);
  });

  it("removing needs a suspension first and takes the person's vaults with them", async () => {
    const bob = await member("bob@example.com");
    const carol = await member("carol@example.com");
    const vault = randomUUID();
    await as(bob).write("post", "/vaults").send({ id: vault, metaCt: rnd(40), envelope: rnd(100) }).expect(201);
    await prisma.keyEnvelope.create({ data: { vaultId: vault, userId: carol.userId, keyVersion: 1, envelope: Buffer.from(rnd(100), "base64url") } });
    await confirm(owner);
    expect(code(await as(owner).write("delete", `/admin/users/${bob.userId}`).expect(409))).toBe("SUSPEND_FIRST");
    await as(owner).write("post", `/admin/users/${bob.userId}/suspend`).expect(204);
    expect((await as(owner).write("delete", `/admin/users/${bob.userId}`).expect(200)).body).toEqual({ removed: true, vaults: 1 });
    expect(await prisma.user.count({ where: { id: bob.userId } })).toBe(0);
    expect(await prisma.vault.count({ where: { id: vault } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: carol.userId, kind: "share.removed" } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { action: "member.remove" } })).toBe(1);
  });

  it("links for people who have not joined yet can be renewed or cancelled", async () => {
    const pending = await prisma.user.create({ data: { email: "new@example.com", status: "PENDING_ACTIVATION" } });
    await prisma.membership.create({ data: { orgId, userId: pending.id } });
    const first = await as(owner).write("post", `/admin/users/${pending.id}/activation`).expect(200);
    const second = await as(owner).write("post", `/admin/users/${pending.id}/activation`).expect(200);
    expect(second.body.activationToken).not.toBe(first.body.activationToken);
    // the first link stopped working
    expect((await post("/auth/register").send({ ...keyMaterial("new@example.com"), token: first.body.activationToken })).status).toBeGreaterThanOrEqual(400);

    const inv = await as(owner).write("post", "/invitations").send({ email: "dave@example.com" }).expect(201);
    expect(inv.body.inviteToken).toBeTruthy();
    const listed = (await as(owner).get("/admin/users").expect(200)).body.invitations;
    expect(listed).toEqual([expect.objectContaining({ email: "dave@example.com" })]);
    const renewed = await as(owner).write("post", `/admin/invitations/${listed[0].id}/renew`).expect(200);
    expect(renewed.body.inviteToken).toBeTruthy();
    const after = (await as(owner).get("/admin/users").expect(200)).body.invitations;
    await as(owner).write("delete", `/admin/invitations/${after[0].id}`).expect(204);
    expect((await as(owner).get("/admin/users").expect(200)).body.invitations).toEqual([]);
  });
});
