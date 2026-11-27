import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface S {
  cookie: string[];
  csrf: string;
  id: string;
  authKey: string;
}

describe("authorization administration", () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (s: S) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    send: (m: "post" | "delete" | "patch", p: string) => http()[m](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  async function login(email: string, authKey: string): Promise<S> {
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, id: res.body.user.id, authKey };
  }
  const stepUp = (s: S) => as(s).send("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);

  async function world() {
    const ok = keyMaterial("owner@example.com");
    await post("/setup").send(ok).expect(201);
    const owner = await login(ok.email, ok.authKey);
    const invite = (await as(owner).send("post", "/invitations").send({ email: "m@example.com" }).expect(201)).body.inviteToken;
    const { orgNameCt: _o, ...mk } = keyMaterial("m@example.com");
    await post("/auth/register").send({ ...mk, token: invite }).expect(201);
    const member = await login(mk.email, mk.authKey);
    return { owner, member };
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

  it("grants and revokes an organization permission, with step-up and audit", async () => {
    const { owner, member } = await world();
    await as(member).get("/audit").expect(403);

    const body = { userId: member.id, permission: "audit.read", effect: "ALLOW", scopeType: "organization" };
    expect((await as(owner).send("post", "/authz/grants").send(body).expect(403)).body.error.code).toBe("STEP_UP_REQUIRED");
    await stepUp(owner);
    const id = (await as(owner).send("post", "/authz/grants").send(body).expect(201)).body.id;
    await as(member).get("/audit").expect(200);

    const list = (await as(owner).get(`/authz/grants?userId=${member.id}`).expect(200)).body.grants;
    expect(list).toEqual([expect.objectContaining({ id, permission: "audit.read", effect: "ALLOW" })]);

    await as(owner).send("delete", `/authz/grants/${id}`).expect(204);
    await as(member).get("/audit").expect(403);
  }, 60_000);

  it("an explicit deny beats an allow, and the simulator shows why", async () => {
    const { owner, member } = await world();
    await stepUp(owner);
    const base = { userId: member.id, permission: "audit.read", scopeType: "organization" };
    await as(owner).send("post", "/authz/grants").send({ ...base, effect: "ALLOW" }).expect(201);
    const sim1 = (await as(owner).send("post", "/authz/simulate").send({ userId: member.id, permission: "audit.read" }).expect(200)).body;
    expect(sim1.decision).toBe("ALLOWED");

    await as(owner).send("post", "/authz/grants").send({ ...base, effect: "DENY" }).expect(201);
    const sim2 = (await as(owner).send("post", "/authz/simulate").send({ userId: member.id, permission: "audit.read" }).expect(200)).body;
    expect(sim2.decision).toBe("DENIED");
    expect(JSON.stringify(sim2.trace)).toMatch(/DENY|deny/);
    await as(member).get("/audit").expect(403);
  }, 60_000);

  it("refuses vault-content grants, unknown permissions, strangers, and escalation", async () => {
    const { owner, member } = await world();
    await stepUp(owner);
    const b = { userId: member.id, effect: "ALLOW", scopeType: "organization" };
    expect((await as(owner).send("post", "/authz/grants").send({ ...b, permission: "item.read" }).expect(400)).body.error.code).toBe("USE_SHARING");
    await as(owner).send("post", "/authz/grants").send({ ...b, permission: "not.a_permission" }).expect(400);
    await as(owner).send("post", "/authz/grants").send({ ...b, userId: "00000000-0000-4000-8000-000000000000", permission: "audit.read" }).expect(404);

    // a delegate with permission.assign cannot hand out what they do not hold themselves
    await as(owner).send("post", "/authz/grants").send({ ...b, permission: "permission.assign" }).expect(201);
    await stepUp(member);
    const res = await as(member).send("post", "/authz/grants").send({ userId: member.id, effect: "ALLOW", scopeType: "organization", permission: "logs.manage_retention" });
    expect(res.status).toBe(403);
  }, 60_000);

  it("menus are rules too, and the overview splits into own and organization figures (ADR-016)", async () => {
    const { owner, member } = await world();
    await stepUp(owner);
    const allowed = async () => (await as(member).get("/me/manifest").expect(200)).body.allowed as string[];
    expect(await allowed()).toEqual(expect.arrayContaining(["sharing.with_me", "sharing.by_me", "overview"]));
    expect(await allowed()).not.toContain("overview.action.org_stats");
    await as(member).get("/admin/overview").expect(403);

    // a person's rule may deny a menu: Sharing goes away for them
    const deny = (await as(owner).send("post", "/authz/grants").send({ userId: member.id, effect: "DENY", scopeType: "organization", permission: "sharing.menu.view" }).expect(201)).body;
    expect(await allowed()).not.toContain("sharing.by_me");
    expect(await allowed()).toContain("overview");
    await as(owner).send("delete", `/authz/grants/${deny.id ?? deny.grant?.id}`).expect(204);

    // organization figures for one person, without the people list
    await as(owner).send("post", "/authz/grants").send({ userId: member.id, effect: "ALLOW", scopeType: "organization", permission: "dashboard.view.org" }).expect(201);
    expect(await allowed()).toContain("overview.action.org_stats");
    expect(await allowed()).not.toContain("admin.users");
    expect((await as(member).get("/admin/overview").expect(200)).body.people.total).toBeGreaterThan(0);
  }, 60_000);

  it("a Deny rule reaches everything: vault.create (the first vault too) and keys in the person's own vault (ADR-017)", async () => {
    const { owner, member } = await world();
    await stepUp(owner);
    const deny = (permissions: string[]) => as(owner).send("post", "/authz/grants/bulk").send({ userId: member.id, permissions, effect: "DENY" }).expect(201);
    const newVault = (id = randomUUID()) => as(member).send("post", "/vaults").send({ id, metaCt: rnd(40), envelope: rnd(100) });
    const allowed = async (vaultId?: string) => (await as(member).get(`/me/manifest${vaultId ? `?vaultId=${vaultId}` : ""}`).expect(200)).body.allowed as string[];

    // a vault of their own first, then the rules
    const mine = randomUUID();
    await newVault(mine).expect(201);
    const item = { type: "login", wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1 };
    await as(member).send("post", `/vaults/${mine}/items`).send({ id: randomUUID(), ...item }).expect(201);
    expect(await allowed(mine)).toEqual(expect.arrayContaining(["vaults.action.create", "vault.items.action.create", "vault.items.action.copy", "vault.items.action.view_decrypted"]));

    await deny(["vault.create", "item.create", "item.copy"]);
    expect((await newVault().expect(403)).body.error.code).toBe("PERMISSION_DENIED");
    // owning the vault does not beat a Deny
    await as(member).send("post", `/vaults/${mine}/items`).send({ id: randomUUID(), ...item }).expect(403);
    const menu = await allowed(mine);
    expect(menu).not.toContain("vaults.action.create");
    expect(menu).not.toContain("vault.items.action.create");
    expect(menu).not.toContain("vault.items.action.copy");
    expect(menu).toContain("vault.items.action.view_decrypted"); // only copying was denied
    // the access check says where it applies
    const sim = (await as(owner).send("post", "/authz/simulate").send({ userId: member.id, permission: "item.create" }).expect(200)).body;
    expect(sim.decision).toBe("DENIED");
    expect(sim.note).toMatch(/every vault/);

    // giving vault contents by a rule is still refused
    expect((await as(owner).send("post", "/authz/grants/bulk").send({ userId: member.id, permissions: ["item.create"], effect: "ALLOW" }).expect(400)).body.error.code).toBe("USE_SHARING");
  }, 60_000);

  it("a person without vaults is stopped at their first one by a Deny on vault.create", async () => {
    const { owner, member } = await world();
    await stepUp(owner);
    await as(owner).send("post", "/authz/grants/bulk").send({ userId: member.id, permissions: ["vault.create"], effect: "DENY" }).expect(201);
    await as(member).send("post", "/vaults").send({ id: randomUUID(), metaCt: rnd(40), envelope: rnd(100) }).expect(403);
  }, 60_000);

  it("roles decide what people may do with keys, and which Settings sections they see (ADR-018)", async () => {
    const { owner, member } = await world();
    await stepUp(owner);
    const roles = async () => (await as(owner).get("/roles").expect(200)).body as { roles: { id: string; key: string | null; permissions: string[]; editable: string[] | null }[] };
    const memberRole = (await roles()).roles.find((r) => r.key === "member")!;
    expect(memberRole.permissions).toEqual(expect.arrayContaining(["item.create", "item.copy", "sharing.menu.view"]));
    expect(memberRole.editable).toEqual(expect.arrayContaining(["item.copy", "sharing.menu.view", "vault.create"]));

    const vault = randomUUID();
    await as(member).send("post", "/vaults").send({ id: vault, metaCt: rnd(40), envelope: rnd(100) }).expect(201);
    const item = { type: "login", wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1 };
    const allowed = async () => (await as(member).get(`/me/manifest?vaultId=${vault}`).expect(200)).body.allowed as string[];

    // taken out of the Member role: nobody may add or copy keys, not even in their own vault
    await as(owner).send("patch", `/roles/${memberRole.id}`).send({ permissions: memberRole.permissions.filter((p) => p !== "item.create" && p !== "item.copy") }).expect(200);
    await as(member).send("post", `/vaults/${vault}/items`).send({ id: randomUUID(), ...item }).expect(403);
    expect(await allowed()).not.toContain("vault.items.action.copy");
    const sim = (await as(owner).send("post", "/authz/simulate").send({ userId: member.id, permission: "item.create" }).expect(200)).body;
    expect(sim.decision).toBe("DENIED");
    expect(sim.note).toMatch(/roles/);

    // given back to some people by another role
    const writers = (await as(owner).send("post", "/roles").send({ name: "Key writers", permissions: ["item.create", "item.copy"] }).expect(201)).body;
    await http().put(`/api/v1/members/${member.id}/roles`).set("Cookie", owner.cookie).set("Origin", ORIGIN).set("x-csrf-token", owner.csrf).send({ roleIds: [writers.id] }).expect(200);
    await as(member).send("post", `/vaults/${vault}/items`).send({ id: randomUUID(), ...item }).expect(201);
    expect(await allowed()).toContain("vault.items.action.copy");

    // a role opens no vault: someone else's vault stays out of reach
    const others = randomUUID();
    await as(owner).send("post", "/vaults").send({ id: others, metaCt: rnd(40), envelope: rnd(100) }).expect(201);
    await as(member).send("post", `/vaults/${others}/items`).send({ id: randomUUID(), ...item }).expect(404);

    // Settings sections: seeing without changing
    const settingsOf = async () => (await as(member).get("/settings").expect(200)).body.settings as { key: string; canEdit: boolean }[];
    expect((await settingsOf()).some((r) => r.key === "security.cors_origins")).toBe(false);
    await as(owner).send("post", "/authz/grants/bulk").send({ userId: member.id, permissions: ["settings.security.view"], effect: "ALLOW" }).expect(201);
    const sec = (await settingsOf()).find((r) => r.key === "security.cors_origins")!;
    expect(sec.canEdit).toBe(false);
    expect((await as(member).get("/me/manifest").expect(200)).body.allowed).toContain("settings.action.view_security");
  }, 60_000);

  it("an ordinary member cannot read or change grants", async () => {
    const { member } = await world();
    await as(member).get("/authz/grants").expect(403);
    await as(member).send("post", "/authz/simulate").send({ userId: member.id, permission: "audit.read" }).expect(403);
    expect((await as(member).get("/authz/permissions").expect(200)).body.permissions.length).toBeGreaterThan(50);
  }, 60_000);
});
