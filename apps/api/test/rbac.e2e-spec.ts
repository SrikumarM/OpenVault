import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { RbacService } from "../src/rbac/rbac.service";
import { ORIGIN, createApp, keyMaterial, resetState, SETUP } from "./helpers";

interface Login {
  userId: string;
  email: string;
  authKey: string;
  cookie: string[];
  csrf: string;
}
interface Node {
  key: string;
  route: string | null;
  children: Node[];
}

jest.setTimeout(30_000); // the first test registers people, and password hashing is slow on a cold start

describe("roles, permissions and the menu", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (c: Login) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", c.cookie),
    send: (m: "post" | "put" | "patch" | "delete", p: string) => http()[m](`/api/v1${p}`).set("Cookie", c.cookie).set("Origin", ORIGIN).set("x-csrf-token", c.csrf),
  });
  const login = async (who: { email: string; authKey: string }): Promise<Login> => {
    const res = await post("/auth/login").send({ email: who.email, authKey: who.authKey }).expect(200);
    return { userId: res.body.user.id, email: who.email, authKey: who.authKey, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken };
  };
  const stepUp = (c: Login) => as(c).send("post", "/auth/step-up").send({ authKey: c.authKey }).expect(204);
  const routes = (nodes: Node[]): string[] => nodes.flatMap((n) => [...(n.route ? [n.route] : []), ...routes(n.children)]);
  const keys = (nodes: Node[]): string[] => nodes.flatMap((n) => [n.key, ...keys(n.children)]);
  const manifest = async (c: Login, vaultId?: string) => (await as(c).get(`/me/manifest${vaultId ? `?vaultId=${vaultId}` : ""}`).expect(200)).body as { permVersion: number; nodes: Node[]; allowed: string[] };

  /** The owner, plus two ordinary members invited the normal way. */
  async function world() {
    const ok = keyMaterial("owner@example.com");
    await post("/setup").send(ok).expect(201);
    const owner = await login(ok);
    const members: Login[] = [];
    for (const email of ["mia@example.com", "noah@example.com"]) {
      const inv = (await as(owner).send("post", "/invitations").send({ email }).expect(201)).body;
      const { orgNameCt: _o, ...mk } = keyMaterial(email);
      await post("/auth/register").send({ ...mk, token: inv.inviteToken }).expect(201);
      members.push(await login(mk));
    }
    return { owner, mia: members[0]!, noah: members[1]! };
  }
  const roleId = async (c: Login, name: string) => ((await as(c).get("/roles").expect(200)).body.roles as { id: string; name: string }[]).find((r) => r.name === name)!.id;

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  it("the menu is built from the database and differs by role", async () => {
    const { owner, mia } = await world();

    const everyone = await manifest(mia);
    expect(routes(everyone.nodes)).toEqual(["/dashboard", "/vaults", "/vault", "/templates", "/sharing", "/sharing/by-me", "/transfer", "/generator", "/settings", "/account"]); // no Audit, Users or Roles
    expect(keys(everyone.nodes)).not.toContain("admin");

    const full = await manifest(owner);
    expect(routes(full.nodes)).toEqual(["/dashboard", "/vaults", "/vault", "/templates", "/sharing", "/sharing/by-me", "/transfer", "/generator", "/audit", "/access/users", "/backups", "/access/roles", "/settings", "/account"]);
    const admin = full.nodes.find((n) => n.key === "admin")!;
    expect(admin).toMatchObject({ route: null });
    expect(admin.children.map((c) => c.key)).toContain("admin.audit"); // the heading holds its pages

    // giving Mia the Auditor role adds the audit page and the people list, and bumps her menu version
    const before = mia && (await manifest(mia)).permVersion;
    await stepUp(owner);
    const auditorId = await roleId(owner, "Auditor");
    await as(owner).send("put", `/members/${mia.userId}/roles`).send({ roleIds: [auditorId] }).expect(200);
    const after = await manifest(mia);
    expect(after.permVersion).toBeGreaterThan(before);
    expect(routes(after.nodes)).toEqual(["/dashboard", "/vaults", "/vault", "/templates", "/sharing", "/sharing/by-me", "/transfer", "/generator", "/audit", "/access/users", "/backups", "/access/roles", "/settings", "/account"]);
    expect(after.allowed).not.toContain("admin.roles.action.create"); // an auditor can look but not change
  });

  it("the menu follows the vault the person is working in", async () => {
    const { owner, mia } = await world();
    const vault = randomUUID();
    await as(owner).send("post", "/vaults").send({ id: vault, metaCt: Buffer.alloc(40, 1).toString("base64url"), envelope: Buffer.alloc(100, 2).toString("base64url") }).expect(201);

    const none = await manifest(owner); // no vault chosen: vault-level tabs and actions are not decided yet
    expect(none.allowed).toContain("vault");
    expect(none.allowed).not.toContain("vault.templates");

    const mine = await manifest(owner, vault);
    expect(mine.allowed).toEqual(expect.arrayContaining(["vault.items", "vault.trash", "vault.settings", "vault.items.action.delete", "vault.items.action.view_decrypted"]));

    // a read-only member sees the logins and can reveal them, but nothing that changes or manages
    await prisma.keyEnvelope.create({ data: { vaultId: vault, userId: mia.userId, keyVersion: 1, envelope: Buffer.alloc(100, 3) } });
    for (const permission of ["vault.read", "item.read"]) await prisma.grant.create({ data: { userId: mia.userId, permission, effect: "ALLOW", scopeType: "vault", scopeId: vault } });
    const readOnly = await manifest(mia, vault);
    expect(readOnly.allowed).toEqual(expect.arrayContaining(["vault.items", "vault.items.action.view_decrypted", "vault.items.action.copy"]));
    for (const hidden of ["vault.templates", "vault.trash", "vault.settings", "vault.items.action.create", "vault.items.action.edit", "vault.items.action.delete", "vault.items.action.share", "vault.items.action.history"]) {
      expect(readOnly.allowed).not.toContain(hidden);
    }
    // someone else's vault tells a stranger nothing
    const eve = (await manifest(mia, randomUUID())).allowed;
    expect(eve).not.toContain("vault.items");
  });

  it("system roles are built in; custom roles are made by administrators who must confirm their password", async () => {
    const { owner } = await world();
    const { roles } = (await as(owner).get("/roles").expect(200)).body;
    expect(roles.map((r: { name: string }) => r.name)).toEqual(["Admin", "Auditor", "Member"]);
    const member = roles.find((r: { name: string }) => r.name === "Member");
    expect(member).toMatchObject({ system: true, members: 3 }); // everyone has it
    expect(member.permissions).toContain("vault.menu.view");
    expect(member.permissions).not.toContain("role.create");
    const admin = roles.find((r: { name: string }) => r.name === "Admin");
    expect(admin.permissions).toContain("member.invite");
    expect(admin.permissions).not.toContain("role.create"); // critical permissions stay with owners
    expect(roles.every((r: { permissions: string[] }) => r.permissions.every((p) => !/^(vault\.(?!menu|create$)|folder|template\.|sharing\.(?!menu))/.test(p)))).toBe(true); // never what opens vault contents; keys (item.*) say what, not where (ADR-018)

    const body = { name: "Helpdesk", description: "Invites people", permissions: ["member.read", "member.invite", "organization.read"] };
    expect((await as(owner).send("post", "/roles").send(body).expect(403)).body.error.code).toBe("STEP_UP_REQUIRED");
    await stepUp(owner);
    const made = (await as(owner).send("post", "/roles").send(body).expect(201)).body;
    await as(owner).send("post", "/roles").send(body).expect(409); // the name is taken

    await as(owner).send("patch", `/roles/${made.id}`).send({ description: "Helps people join", permissions: ["member.read"] }).expect(200);
    const after = (await as(owner).get("/roles").expect(200)).body.roles.find((r: { id: string }) => r.id === made.id);
    expect(after).toMatchObject({ description: "Helps people join", permissions: ["member.read"], system: false, members: 0 });

    await as(owner).send("delete", `/roles/${made.id}`).expect(200);
    await as(owner).send("delete", `/roles/${made.id}`).expect(404);
    expect(await prisma.auditEvent.count({ where: { action: { in: ["role.create", "role.update", "role.delete"] } } })).toBe(3);
  });

  it("built-in roles cannot be changed or deleted, and roles cannot carry access to vault contents", async () => {
    const { owner } = await world();
    await stepUp(owner);
    const admin = await roleId(owner, "Admin");
    expect((await as(owner).send("patch", `/roles/${admin}`).send({ name: "Boss" }).expect(403)).body.error.code).toBe("SYSTEM_ROLE");
    expect((await as(owner).send("delete", `/roles/${admin}`).expect(403)).body.error.code).toBe("SYSTEM_ROLE");

    for (const permissions of [["vault.read"], ["folder.read"], ["export.plaintext"], ["template.manage"], ["sharing.create"], ["not.a.permission"]]) {
      await as(owner).send("post", "/roles").send({ name: "Sneaky", permissions }).expect(400);
    }
    expect((await as(owner).send("post", "/roles").send({ name: "Sneaky", permissions: ["vault.read"] }).expect(400)).body.error.code).toBe("NOT_ASSIGNABLE");
    // what people may do with keys is fine: a role says what, owning or sharing a vault says where (ADR-018)
    await as(owner).send("post", "/roles").send({ name: "Key readers", permissions: ["item.read"] }).expect(201);
    // the menu-only permissions are fine
    await as(owner).send("post", "/roles").send({ name: "Vault viewer", permissions: ["vault.menu.view"] }).expect(201);
  });

  it("nobody can give more than they hold, and people cannot raise themselves", async () => {
    const { owner, mia, noah } = await world();
    await stepUp(owner);
    // Mia becomes a role manager with a few permissions of her own
    const manager = (await as(owner).send("post", "/roles").send({ name: "Role manager", permissions: ["role.read", "role.create", "role.assign", "organization.read", "member.read"] }).expect(201)).body;
    await as(owner).send("put", `/members/${mia.userId}/roles`).send({ roleIds: [manager.id] }).expect(200);
    await stepUp(mia);

    // she cannot put something she lacks into a role...
    const over = await as(mia).send("post", "/roles").send({ name: "Too much", permissions: ["member.invite"] }).expect(403);
    expect(over.body.error).toMatchObject({ code: "ESCALATION", details: { permissions: ["member.invite"] } });
    // ...but can use what she holds
    const small = (await as(mia).send("post", "/roles").send({ name: "Lookers", permissions: ["member.read"] }).expect(201)).body;
    await as(mia).send("put", `/members/${noah.userId}/roles`).send({ roleIds: [small.id] }).expect(200);
    // she cannot hand out a role that holds more than she does, nor give herself one
    const adminRole = await roleId(owner, "Admin");
    expect((await as(mia).send("put", `/members/${noah.userId}/roles`).send({ roleIds: [adminRole] }).expect(403)).body.error.code).toBe("ESCALATION");
    expect((await as(mia).send("put", `/members/${mia.userId}/roles`).send({ roleIds: [manager.id, small.id] }).expect(403)).body.error.code).toBe("SELF_ESCALATION");
    // and ordinary members cannot touch roles at all
    await stepUp(noah);
    await as(noah).send("post", "/roles").send({ name: "Mine", permissions: [] }).expect(403);
    await as(noah).get("/roles").expect(403); // he can see people (member.read) but not roles (role.read)
  });

  it("assigning roles has rules: owners, the Member role and other organizations", async () => {
    const { owner, mia } = await world();
    await stepUp(owner);
    const member = await roleId(owner, "Member");
    const auditor = await roleId(owner, "Auditor");
    const ownerRow = await prisma.membership.findFirstOrThrow({ where: { userId: owner.userId } });
    expect((await as(owner).send("put", `/members/${owner.userId}/roles`).send({ roleIds: [auditor] }).expect(400)).body.error.code).toBe("OWNER_HAS_ALL");
    expect((await as(owner).send("put", `/members/${mia.userId}/roles`).send({ roleIds: [member] }).expect(400)).body.error.code).toBe("BASELINE_ROLE");
    await as(owner).send("put", `/members/${mia.userId}/roles`).send({ roleIds: [randomUUID()] }).expect(404);
    await as(owner).send("put", `/members/${randomUUID()}/roles`).send({ roleIds: [] }).expect(404);

    await as(owner).send("put", `/members/${mia.userId}/roles`).send({ roleIds: [auditor] }).expect(200);
    const listed = (await as(owner).get("/authz/members").expect(200)).body.members.find((m: { userId: string }) => m.userId === mia.userId);
    expect(listed.roles).toEqual([{ id: auditor, name: "Auditor" }]);
    await as(owner).send("put", `/members/${mia.userId}/roles`).send({ roleIds: [] }).expect(200); // takes it away again
    expect(await prisma.memberRole.count({ where: { membershipId: { not: ownerRow.id } } })).toBe(0);

    // deleting a role someone holds takes it from them and refreshes their menu
    const custom = (await as(owner).send("post", "/roles").send({ name: "Temp", permissions: ["logs.menu.view", "audit.read"] }).expect(201)).body;
    await as(owner).send("put", `/members/${mia.userId}/roles`).send({ roleIds: [custom.id] }).expect(200);
    expect(routes((await manifest(mia)).nodes)).toContain("/audit");
    await as(owner).send("delete", `/roles/${custom.id}`).expect(200);
    expect(routes((await manifest(mia)).nodes)).not.toContain("/audit");
  });

  it("a role grants exactly its permissions, an explicit deny beats it, and the owner is unaffected by roles", async () => {
    const { owner, mia } = await world();
    await stepUp(owner);
    // the audit log needs logs.read: Mia has none of it until the Auditor role
    await as(mia).get("/audit").expect(403);
    const auditorId = await roleId(owner, "Auditor");
    await as(owner).send("put", `/members/${mia.userId}/roles`).send({ roleIds: [auditorId] }).expect(200);
    await as(mia).get("/audit").expect(200);
    await as(mia).get("/authz/grants").expect(200); // permission.read is in the Auditor role
    await as(mia).send("post", "/audit/purge").send({}).expect(403); // but nothing destructive

    // a DENY for her always wins over what her role says
    await prisma.grant.create({ data: { userId: mia.userId, permission: "audit.read", effect: "DENY", scopeType: "organization", scopeId: (await prisma.organization.findFirstOrThrow()).id } });
    await as(mia).get("/audit").expect(403);

    // the simulator tells an administrator which rule decided
    const sim = (await as(owner).send("post", "/authz/simulate").send({ userId: mia.userId, permission: "member.read" }).expect(200)).body;
    expect(sim.decision).toBe("ALLOWED");
    expect(JSON.stringify(sim.trace)).toContain("role:");
  });

  it("the menu, the roles and the manifest are in step with the code after a restart", async () => {
    const { owner } = await world();
    const orgId = (await prisma.organization.findFirstOrThrow()).id;
    // someone tampers with a built-in role and the menu tree
    const auditor = await prisma.role.findFirstOrThrow({ where: { orgId, key: "auditor" } });
    await prisma.rolePermission.create({ data: { roleId: auditor.id, permission: "role.create" } });
    await prisma.rolePermission.deleteMany({ where: { roleId: auditor.id, permission: "audit.read" } });
    await prisma.resource.update({ where: { key: "admin.audit" }, data: { permission: "role.create" } });
    await prisma.resource.create({ data: { key: "old.page", type: "MENU", label: "Old", route: "/old", active: true } });

    await app.get(RbacService).onModuleInit();
    const fixed = await prisma.rolePermission.findMany({ where: { roleId: auditor.id } });
    expect(fixed.map((r) => r.permission)).toContain("audit.read");
    expect(fixed.map((r) => r.permission)).not.toContain("role.create");
    expect((await prisma.resource.findUniqueOrThrow({ where: { key: "admin.audit" } })).permission).toBe("logs.menu.view");
    expect((await prisma.resource.findUniqueOrThrow({ where: { key: "old.page" } })).active).toBe(false);
    expect(routes((await manifest(owner)).nodes)).not.toContain("/old");
    await prisma.resource.delete({ where: { key: "old.page" } });
  });

  it("who am I: /auth/me carries the organization, roles and the menu version", async () => {
    const { owner, mia } = await world();
    const me = (await as(owner).get("/auth/me").expect(200)).body;
    expect(me.organization).toMatchObject({ owner: true, roles: ["Member"] });
    expect(me.permVersion).toBe(0);
    await stepUp(owner);
    const adminId = await roleId(owner, "Admin");
    await as(owner).send("put", `/members/${mia.userId}/roles`).send({ roleIds: [adminId] }).expect(200);
    const hers = (await as(mia).get("/auth/me").expect(200)).body;
    expect(hers.organization).toMatchObject({ owner: false, roles: ["Member", "Admin"] });
    expect(hers.permVersion).toBe(1);
  });
});
