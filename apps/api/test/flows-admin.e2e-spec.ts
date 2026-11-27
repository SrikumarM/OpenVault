import "reflect-metadata";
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

const KDF = { alg: "argon2id", m: 65536, t: 3, p: 1 };
const temporary = (mustChange = false) => ({ kdfSalt: rnd(16), kdfParams: KDF, authKey: rnd(32), mustChange });
const material = () => {
  const { email: _e, orgNameCt: _o, ...rest } = keyMaterial("x@example.com");
  return rest;
};

jest.setTimeout(90_000); // several sign-ins per test, and the shared test machine is busy

/**
 * Administration flows cell by cell: who acts (owner, admin, custom role, someone denied, someone suspended) on whom
 * (themselves, an owner, a member, someone suspended or gone). Each test is one cell the other specs do not cover.
 */
describe("flows: administration, roles, rules and settings", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orgId: string;
  let owner: Session;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code;

  async function login(email: string, authKey: string): Promise<Session> {
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { userId: res.body.user.id, email, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, authKey };
  }
  const as = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    write: (method: "post" | "put" | "patch" | "delete", p: string) => http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const confirm = (s: Session) => as(s).write("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);
  async function member(email: string, roleKey?: string, permissions?: string[]): Promise<Session> {
    const authKey = rnd(32);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey) } });
    const m = await prisma.membership.create({ data: { orgId, userId: user.id } });
    const role = roleKey
      ? await prisma.role.findFirstOrThrow({ where: { orgId, key: roleKey } })
      : permissions
        ? await prisma.role.create({ data: { orgId, name: `Custom ${email}`, permissions: { create: permissions.map((permission) => ({ permission })) } } })
        : null;
    if (role) await prisma.memberRole.create({ data: { membershipId: m.id, roleId: role.id } });
    return login(email, authKey);
  }
  const deny = (userId: string, permission: string) => prisma.grant.create({ data: { userId, permission, effect: "DENY", scopeType: "organization", scopeId: orgId } });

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
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: ["invite", "admin_created"] } });
  });

  // ---- People: suspend, reactivate, remove ----

  it("someone suspended before their first sign-in cannot finish it with a temporary password until reactivated", async () => {
    const temp = temporary();
    const { userId } = (await as(owner).write("post", "/users").send({ email: "dana@example.com", temporaryPassword: temp }).expect(201)).body;
    await confirm(owner);
    await as(owner).write("post", `/admin/users/${userId}/suspend`).expect(204);

    const r = await post("/auth/login").send({ email: "dana@example.com", authKey: temp.authKey });
    expect(code(r)).not.toBe("PASSWORD_SETUP_REQUIRED");
    if (r.body.error?.details?.ticket) await post("/auth/first-sign-in").send({ ticket: r.body.error.details.ticket, ...material() });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).status).not.toBe("ACTIVE");
    // no new temporary password for someone suspended either
    expect(code(await as(owner).write("post", `/admin/users/${userId}/temporary-password`).send(temporary()).expect(409))).toBe("NOT_PENDING");

    await as(owner).write("post", `/admin/users/${userId}/reactivate`).expect(204);
    const step = await post("/auth/login").send({ email: "dana@example.com", authKey: temp.authKey }).expect(403);
    expect(code(step)).toBe("PASSWORD_SETUP_REQUIRED");
    const mine = material();
    await post("/auth/first-sign-in").send({ ticket: step.body.error.details.ticket, ...mine }).expect(200);
    await post("/auth/login").send({ email: "dana@example.com", authKey: mine.authKey }).expect(200);
  });

  it("someone suspended before using their activation link cannot use it until reactivated", async () => {
    const made = (await as(owner).write("post", "/users").send({ email: "eve@example.com" }).expect(201)).body;
    expect(made.activationToken).toEqual(expect.any(String));
    await confirm(owner);
    await as(owner).write("post", `/admin/users/${made.userId}/suspend`).expect(204);
    const { orgNameCt: _o, ...km } = keyMaterial("eve@example.com");
    expect((await post("/auth/register").send({ ...km, token: made.activationToken })).status).toBeGreaterThanOrEqual(400);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: made.userId } })).status).not.toBe("ACTIVE");
    expect((await post("/auth/login").send({ email: km.email, authKey: km.authKey })).status).toBeGreaterThanOrEqual(400);

    await as(owner).write("post", `/admin/users/${made.userId}/reactivate`).expect(204);
    await post("/auth/register").send({ ...km, token: made.activationToken }).expect(201);
    await post("/auth/login").send({ email: km.email, authKey: km.authKey }).expect(200);
  });

  it("an owner may reset another owner's sign-in, but never suspend or remove them", async () => {
    const second = await member("second@example.com");
    await prisma.membership.updateMany({ where: { userId: second.userId }, data: { isOwner: true } });
    await confirm(owner);
    await as(owner).write("post", `/admin/users/${second.userId}/mfa/reset`).expect(204);
    expect(code(await as(owner).write("post", `/admin/users/${second.userId}/suspend`).expect(409))).toBe("OWNER_PROTECTED");
    expect(code(await as(owner).write("delete", `/admin/users/${second.userId}`).expect(409))).toBe("OWNER_PROTECTED");
    expect(await prisma.membership.count({ where: { userId: second.userId, suspendedAt: null } })).toBe(1);
  });

  it("nobody acts on themselves from the people list, whatever the action", async () => {
    await confirm(owner);
    const me = owner.userId;
    const attempts = [
      () => as(owner).write("post", `/admin/users/${me}/mfa/reset`),
      () => as(owner).write("post", `/admin/users/${me}/passkeys/reset`),
      () => as(owner).write("post", `/admin/users/${me}/sessions/revoke`),
      () => as(owner).write("post", `/admin/users/${me}/unlock-sign-in`),
      () => as(owner).write("post", `/admin/users/${me}/reactivate`),
      () => as(owner).write("post", `/admin/users/${me}/activation`),
      () => as(owner).write("post", `/admin/users/${me}/temporary-password`).send(temporary()),
      () => as(owner).write("delete", `/admin/users/${me}`),
    ];
    for (const a of attempts) expect(code(await a().expect(400))).toBe("NOT_SELF");
  });

  it("someone removed is gone: every action on them answers 404", async () => {
    const bob = await member("bob@example.com");
    await confirm(owner);
    await as(owner).write("post", `/admin/users/${bob.userId}/suspend`).expect(204);
    await as(owner).write("delete", `/admin/users/${bob.userId}`).expect(200);
    for (const p of ["suspend", "reactivate", "mfa/reset", "sessions/revoke"]) await as(owner).write("post", `/admin/users/${bob.userId}/${p}`).expect(404);
    await as(owner).write("delete", `/admin/users/${bob.userId}`).expect(404);
  });

  it("someone who never joined can be removed without suspending them first", async () => {
    const made = (await as(owner).write("post", "/users").send({ email: "nojoin@example.com" }).expect(201)).body;
    await confirm(owner);
    expect((await as(owner).write("delete", `/admin/users/${made.userId}`).expect(200)).body).toEqual({ removed: true, vaults: 0 });
  });

  it("an administrator suspended while signed in can do nothing administrative with the open session", async () => {
    const adam = await member("adam@example.com", "admin");
    const bob = await member("bob@example.com");
    await prisma.membership.updateMany({ where: { userId: adam.userId }, data: { suspendedAt: new Date() } });
    await as(adam).get("/admin/users").expect((r) => expect([401, 403]).toContain(r.status));
    await as(adam).write("post", `/admin/users/${bob.userId}/sessions/revoke`).expect((r) => expect([401, 403]).toContain(r.status));
  });

  it("a Deny rule beats the Admin role for suspending, even with a confirmed password", async () => {
    const adam = await member("adam@example.com", "admin");
    const bob = await member("bob@example.com");
    await deny(adam.userId, "member.suspend");
    await confirm(adam);
    expect(code(await as(adam).write("post", `/admin/users/${bob.userId}/suspend`).expect(403))).toBe("PERMISSION_DENIED");
    expect(await prisma.membership.count({ where: { userId: bob.userId, suspendedAt: null } })).toBe(1);
  });

  // ---- A person's own rules ----

  it("only an owner removes a rule another owner set for an owner", async () => {
    const second = await member("second@example.com");
    await prisma.membership.updateMany({ where: { userId: second.userId }, data: { isOwner: true } });
    await confirm(owner);
    const { id } = (await as(owner).write("post", "/authz/grants").send({ userId: second.userId, permission: "audit.export", effect: "DENY", scopeType: "organization" }).expect(201)).body;
    const rules = await member("rules@example.com", undefined, ["permission.assign", "permission.revoke", "permission.read", "member.read"]);
    await confirm(rules);
    expect(code(await as(rules).write("delete", `/authz/grants/${id}`).expect(403))).toBe("OWNER_PROTECTED");
    expect(code(await as(rules).write("post", "/authz/grants/bulk-delete").send({ ids: [id] }).expect(403))).toBe("OWNER_PROTECTED");
    expect(await prisma.grant.count({ where: { id } })).toBe(1);
    // the other owner may
    await as(owner).write("delete", `/authz/grants/${id}`).expect(204);
  });

  it("nobody adds or removes their own rules: a Deny cannot be lifted by the person it stops", async () => {
    const rules = await member("rules@example.com", undefined, ["permission.assign", "permission.revoke", "permission.read", "member.read", "audit.read"]);
    const own = await deny(rules.userId, "audit.read");
    await confirm(rules);
    await as(rules).get("/audit").expect(403);
    expect(code(await as(rules).write("delete", `/authz/grants/${own.id}`).expect(400))).toBe("NOT_SELF");
    expect(code(await as(rules).write("post", "/authz/grants/bulk-delete").send({ ids: [own.id] }).expect(400))).toBe("NOT_SELF");
    await as(rules).get("/audit").expect(403);
    expect(code(await as(rules).write("post", "/authz/grants").send({ userId: rules.userId, permission: "member.read", effect: "DENY", scopeType: "organization" }).expect(400))).toBe("NOT_SELF");
    expect(code(await as(rules).write("post", "/authz/grants/bulk").send({ userId: rules.userId, permissions: ["member.read"], effect: "DENY" }).expect(400))).toBe("NOT_SELF");
    // an owner cannot lock themselves out with a rule either
    await confirm(owner);
    expect(code(await as(owner).write("post", "/authz/grants").send({ userId: owner.userId, permission: "permission.revoke", effect: "DENY", scopeType: "organization" }).expect(400))).toBe("NOT_SELF");
    expect(await prisma.grant.count({ where: { userId: owner.userId } })).toBe(0);
  });

  it("someone denied a permission cannot Allow it to anyone else", async () => {
    const rules = await member("rules@example.com", undefined, ["permission.assign", "member.read", "member.invite"]);
    const bob = await member("bob@example.com");
    await deny(rules.userId, "member.invite");
    await confirm(rules);
    expect(code(await as(rules).write("post", "/authz/grants").send({ userId: bob.userId, permission: "member.invite", effect: "ALLOW", scopeType: "organization" }).expect(403))).toBe("PERMISSION_DENIED");
    expect(code(await as(rules).write("post", "/authz/grants/bulk").send({ userId: bob.userId, permissions: ["member.invite"], effect: "ALLOW" }).expect(403))).toBe("PERMISSION_DENIED");
    expect(await prisma.grant.count({ where: { userId: bob.userId } })).toBe(0);
  });

  // ---- Roles ----

  it("editing a role cannot add what the editor does not hold", async () => {
    await confirm(owner);
    const team = (await as(owner).write("post", "/roles").send({ name: "Team", permissions: ["member.read"] }).expect(201)).body;
    const mia = await member("mia@example.com", undefined, ["role.read", "role.update", "organization.read", "member.read"]);
    await confirm(mia);
    const r = await as(mia).write("patch", `/roles/${team.id}`).send({ permissions: ["member.read", "member.invite"] }).expect(403);
    expect(code(r)).toBe("ESCALATION");
    expect((await prisma.rolePermission.findMany({ where: { roleId: team.id } })).map((p) => p.permission)).toEqual(["member.read"]);
  });

  // ---- Settings ----

  it("settings saved at the same moment all stick", async () => {
    await confirm(owner);
    const values: Record<string, number> = {
      "org.clipboard_clear_seconds": 45,
      "security.password_min_length": 20,
      "security.login_attempts_per_minute": 50,
      "security.login_block_minutes": 7,
      "security.lockout_attempts": 9,
      "security.lockout_window_minutes": 16,
      "security.lockout_minutes": 17,
      "security.background_lock_minutes": 3,
      "security.trust_browser_days": 11,
    };
    await Promise.all(Object.entries(values).map(([key, value]) => as(owner).write("put", `/settings/${key}`).send({ value }).expect(200)));
    const saved = (await prisma.instanceSettings.findUniqueOrThrow({ where: { id: 1 } })).settings as Record<string, unknown>;
    expect(saved).toMatchObject(values);
  });

  // ---- Audit ----

  it("delivering the audit log now works after confirming the password, and not before", async () => {
    expect(code(await as(owner).write("post", "/audit/forward").send({}).expect(403))).toBe("STEP_UP_REQUIRED");
    await confirm(owner);
    expect((await as(owner).write("post", "/audit/forward").send({}).expect(200)).body).toEqual({ sent: 0 });
  });

  // ---- Notifications ----

  it("nobody marks someone else's notification as read", async () => {
    const bob = await member("bob@example.com");
    const n = await prisma.notification.create({ data: { userId: bob.userId, kind: "security.mfa_reset_by_admin" } });
    await as(owner).write("post", `/notifications/${n.id}/read`).expect(204);
    await as(owner).write("post", "/notifications/read-all").expect(204);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: n.id } })).readAt).toBeNull();
    expect((await as(bob).get("/notifications").expect(200)).body.unread).toBe(1);
  });
});
