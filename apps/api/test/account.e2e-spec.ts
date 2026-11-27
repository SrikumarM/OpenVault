import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { RbacService } from "../src/rbac/rbac.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  userId: string;
  email: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

/**
 * Own and any: every person manages their own sign-in (passkeys, authenticator app, sessions, password, recovery
 * escrow, their activity) behind self-service permissions an organization can take out of the Member role, and nobody
 * can do those things to someone else except through the separate administrative permissions.
 */
describe("your account: self-service (own) versus administration (any)", () => {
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
    write: (method: "post" | "put" | "patch" | "delete", p: string) => http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const confirm = (s: Session) => as(s).write("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);
  async function member(email: string): Promise<Session> {
    const authKey = rnd(32);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey) } });
    await prisma.membership.create({ data: { orgId, userId: user.id } });
    return login(email, authKey);
  }
  const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code;
  const memberRole = async (s: Session) => {
    const r = (await as(s).get("/roles").expect(200)).body as { roles: { id: string; key: string | null; permissions: string[]; editable: string[] | null }[]; catalog: { key: string; own?: boolean; counterpart?: string | null }[] };
    return { role: r.roles.find((x) => x.key === "member")!, catalog: r.catalog };
  };
  /** Takes these self-service permissions out of the Member role, as an owner would on the Roles page. */
  async function withdraw(...permissions: string[]) {
    await confirm(owner);
    const { role } = await memberRole(owner);
    await as(owner).write("patch", `/roles/${role.id}`).send({ permissions: role.permissions.filter((p) => !permissions.includes(p)) }).expect(200);
  }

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

  it("everyone sees their own account, and only their own", async () => {
    const bob = await member("bob@example.com");
    const me = (await as(bob).get("/account").expect(200)).body;
    expect(me.user).toMatchObject({ email: "bob@example.com", you: true, owner: false, status: "ACTIVE", mfa: { totp: false, passkeys: 0 }, sessions: 1 });
    expect(me.policy).toEqual({ mfaRequired: false, escrowEnabled: false });
    // the organization-wide list stays administrative
    await as(bob).get("/admin/users").expect(403);
  });

  it("self-service is on for members by default and comes with its administrative counterpart", async () => {
    const { role, catalog } = await memberRole(owner);
    for (const p of ["account.passkeys.manage", "account.mfa.manage", "account.sessions.manage", "account.password.change", "account.escrow.enroll", "account.activity.read"]) {
      expect(role.permissions).toContain(p);
      expect(role.editable).toContain(p);
    }
    // self-service, template files, menus, your own Overview, creating vaults, the Generator and keys (ADR-018)
    expect(role.editable!.every((p) => /^(account\.|templates\.|item\.|generator\.)/.test(p) || p.endsWith(".menu.view") || p === "dashboard.view.own" || p === "vault.create")).toBe(true);
    expect(role.editable).not.toContain("preferences.read");
    expect(catalog.find((c) => c.key === "account.passkeys.manage")).toMatchObject({ own: true, counterpart: "member.reset_passkeys" });
    expect(catalog.find((c) => c.key === "account.password.change")).toMatchObject({ own: true, counterpart: null });
    // the retired permissions are gone
    expect(catalog.map((c) => c.key)).not.toContain("session.revoke");

    const bob = await member("bob@example.com");
    await confirm(bob);
    const options = (await as(bob).write("post", "/auth/passkeys/register/options").send({}).expect(200)).body;
    // the ceremony is for the person signed in, whoever they might want it for
    expect(options.user.name).toBe("bob@example.com");
  });

  it("nobody can register a passkey for someone else", async () => {
    const bob = await member("bob@example.com");
    await confirm(owner);
    // no route takes a person: a body naming one is refused, and the administrative side has no registration at all
    expect(code(await as(owner).write("post", "/auth/passkeys/register/options").send({ userId: bob.userId }).expect(400))).toBe("VALIDATION_ERROR");
    await as(owner).write("post", `/admin/users/${bob.userId}/passkeys/register/options`).send({}).expect(404);
    await as(owner).write("post", `/admin/users/${bob.userId}/passkeys`).send({}).expect(404);
    // and the any-scope actions never apply to yourself
    expect(code(await as(owner).write("post", `/admin/users/${owner.userId}/passkeys/reset`).expect(400))).toBe("NOT_SELF");
  });

  it("an organization can take a self-service permission out of the Member role, and it stays out", async () => {
    const bob = await member("bob@example.com");
    await withdraw("account.passkeys.manage");
    await confirm(bob);
    expect(code(await as(bob).write("post", "/auth/passkeys/register/options").send({}).expect(403))).toBe("SELF_SERVICE_OFF");
    const cred = await prisma.webAuthnCredential.create({ data: { userId: bob.userId, credentialId: rnd(16), publicKey: Buffer.from(rnd(32), "base64url"), name: "Laptop" } });
    expect(code(await as(bob).write("delete", `/auth/passkeys/${cred.id}`).expect(403))).toBe("SELF_SERVICE_OFF");
    // listing your own is still fine, and the menu no longer offers the action
    expect((await as(bob).get("/auth/passkeys").expect(200)).body.passkeys).toHaveLength(1);
    expect((await as(bob).get("/me/manifest").expect(200)).body.allowed).not.toContain("account.action.passkeys");
    expect((await as(bob).get("/me/manifest").expect(200)).body.allowed).toContain("account.action.mfa");

    // owners hold every organization permission; administrators keep it through the Admin role
    await confirm(owner);
    await as(owner).write("post", "/auth/passkeys/register/options").send({}).expect(200);

    // a restart re-syncs the built-in roles but keeps the organization's choice
    await app.get(RbacService).ensureOrgRoles(orgId);
    expect((await memberRole(owner)).role.permissions).not.toContain("account.passkeys.manage");

    // a role gives it back to chosen people...
    const made = (await as(owner).write("post", "/roles").send({ name: "Passkey users", permissions: ["account.passkeys.manage"] }).expect(201)).body;
    await as(owner).write("put", `/members/${bob.userId}/roles`).send({ roleIds: [made.id] }).expect(200);
    await as(bob).write("post", "/auth/passkeys/register/options").send({}).expect(200);
    // ...and an explicit DENY for one person still wins
    await prisma.grant.create({ data: { userId: bob.userId, permission: "account.passkeys.manage", effect: "DENY", scopeType: "organization", scopeId: orgId } });
    expect(code(await as(bob).write("post", "/auth/passkeys/register/options").send({}).expect(403))).toBe("SELF_SERVICE_OFF");
  });

  it("only the self-service part of a built-in role can change", async () => {
    await confirm(owner);
    const { role } = await memberRole(owner);
    expect(code(await as(owner).write("patch", `/roles/${role.id}`).send({ permissions: role.permissions.filter((p) => p !== "preferences.read") }).expect(403))).toBe("SYSTEM_ROLE");
    expect(code(await as(owner).write("patch", `/roles/${role.id}`).send({ permissions: [...role.permissions, "member.read"] }).expect(403))).toBe("SYSTEM_ROLE");
    expect(code(await as(owner).write("patch", `/roles/${role.id}`).send({ name: "Everyone", permissions: role.permissions }).expect(403))).toBe("SYSTEM_ROLE");
    // the change is audited and refreshes everyone's menu
    const bob = await member("bob@example.com");
    const before = (await prisma.user.findUniqueOrThrow({ where: { id: bob.userId } })).permVersion;
    await as(owner).write("patch", `/roles/${role.id}`).send({ permissions: role.permissions.filter((p) => p !== "account.escrow.enroll") }).expect(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: bob.userId } })).permVersion).toBe(before + 1);
    expect(await prisma.auditEvent.count({ where: { action: "role.update", resource: `role:${role.id}` } })).toBe(1);
    // a member cannot change it at all
    await confirm(bob);
    await as(bob).write("patch", `/roles/${role.id}`).send({ permissions: role.permissions }).expect(403);
  });

  it("each self-service route follows its permission", async () => {
    const bob = await member("bob@example.com");
    const second = await login(bob.email, bob.authKey);
    await withdraw("account.mfa.manage", "account.sessions.manage", "account.password.change", "account.escrow.enroll");
    await confirm(bob);
    expect(code(await as(bob).write("post", "/auth/mfa/setup").expect(403))).toBe("SELF_SERVICE_OFF");
    expect(code(await as(bob).write("post", "/auth/mfa/disable").send({ code: "123456" }).expect(403))).toBe("SELF_SERVICE_OFF");
    expect(code(await as(bob).write("post", "/auth/account-password/change").send({ currentAuthKey: bob.authKey, kdfSalt: rnd(16), kdfParams: { alg: "argon2id", m: 65536, t: 3, p: 1 }, authKey: rnd(32) }).expect(403))).toBe("SELF_SERVICE_OFF");
    expect(code(await as(bob).write("post", "/auth/passphrase/change").send({ vaultKdfSalt: rnd(16), vaultKdfParams: { alg: "argon2id", m: 65536, t: 3, p: 1 }, wrappedAccountKey: rnd(60) }).expect(403))).toBe("SELF_SERVICE_OFF");
    expect(code(await as(bob).write("post", "/escrow/enroll").send({ envelope: rnd(120) }).expect(403))).toBe("SELF_SERVICE_OFF");
    expect(code(await as(bob).write("post", "/auth/sessions/revoke-others").expect(403))).toBe("SELF_SERVICE_OFF");
    const sessions = (await as(bob).get("/auth/sessions").expect(200)).body.sessions as { id: string; current: boolean }[];
    const other = sessions.find((s) => !s.current)!;
    expect(code(await as(bob).write("delete", `/auth/sessions/${other.id}`).expect(403))).toBe("SELF_SERVICE_OFF");
    // signing out of the session in use is always possible
    const mine = (await as(second).get("/auth/sessions").expect(200)).body.sessions.find((s: { current: boolean }) => s.current);
    await as(second).write("delete", `/auth/sessions/${mine.id}`).expect(200);
    await as(second).get("/auth/me").expect(401);
    // the administrator's side is untouched
    await confirm(owner);
    await as(owner).write("post", `/admin/users/${bob.userId}/sessions/revoke`).expect(200);
  });

  it("your activity: what you did and what was done to your account, nobody else's", async () => {
    const bob = await member("bob@example.com");
    const carol = await member("carol@example.com");
    await confirm(bob);
    await confirm(carol);
    await confirm(owner);
    await as(owner).write("post", `/admin/users/${bob.userId}/sessions/revoke`).expect(200);
    const again = await login(bob.email, bob.authKey);
    const { events } = (await as(again).get("/account/activity").expect(200)).body as { events: { action: string; by: string | null }[] };
    expect(events.find((e) => e.action === "member.sessions_revoke")).toMatchObject({ by: "owner@example.com" });
    expect(events.filter((e) => e.action === "auth.step_up")).toEqual([expect.objectContaining({ by: null })]);
    expect(events.some((e) => e.by === "carol@example.com")).toBe(false);

    await withdraw("account.activity.read");
    expect(code(await as(again).get("/account/activity").expect(403))).toBe("SELF_SERVICE_OFF");
    // the organization-wide log needs audit.read either way
    await as(again).get("/audit").expect(403);
  });
});
