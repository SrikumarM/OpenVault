import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, fp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  userId: string;
  email: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

/** A real (tiny) PNG of the given size, as the browser's canvas would make it. */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]); // CRC is not checked by the server
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * The organization features around the vault: the password asked only when needed, the organization overview, audit
 * filters, the icon library, sharing rules and template files.
 */
describe("organization features", () => {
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
  async function member(email: string, roleKey?: string, publicKey = true): Promise<Session> {
    const authKey = rnd(32);
    const pk = rnd(32);
    const user = await prisma.user.create({
      data: { email, status: "ACTIVE", authHash: await hash(authKey), ...(publicKey ? { publicKey: Buffer.from(pk, "base64url"), publicKeyFingerprint: fp(pk) } : {}) },
    });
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

  it("tells the app until when the confirmed password counts, so it asks only when needed", async () => {
    expect((await as(owner).get("/auth/step-up").expect(200)).body.validUntil).toBeNull();
    await confirm(owner);
    const until = new Date((await as(owner).get("/auth/step-up").expect(200)).body.validUntil).getTime();
    expect(until - Date.now()).toBeGreaterThan(290_000);
    await prisma.session.updateMany({ where: { userId: owner.userId }, data: { stepUpAt: new Date(Date.now() - 301_000) } });
    expect((await as(owner).get("/auth/step-up").expect(200)).body.validUntil).toBeNull();
    // a wrong password is said as such; many tries are slowed down
    expect(code(await as(owner).write("post", "/auth/step-up").send({ authKey: rnd(32) }).expect(401))).toBe("INVALID_CREDENTIALS");
  });

  it("the organization in figures, for those who may see the people", async () => {
    const bob = await member("bob@example.com");
    const auditor = await member("audrey@example.com", "auditor");
    await prisma.user.update({ where: { id: bob.userId }, data: { totpEnabledAt: new Date() } });
    await prisma.user.create({ data: { email: "pending@example.com", status: "PENDING_ACTIVATION", memberships: { create: { orgId } } } });
    const gone = await member("gone@example.com");
    await prisma.membership.updateMany({ where: { userId: gone.userId }, data: { suspendedAt: new Date() } });
    await prisma.session.updateMany({ where: { userId: bob.userId }, data: { lastSeenAt: new Date(Date.now() - 30 * 60_000) } }); // not online now
    await prisma.invitation.create({ data: { kind: "ORG_INVITE", email: "late@example.com", tokenHash: rnd(32), createdBy: owner.userId, expiresAt: new Date(Date.now() - 1000) } });
    await prisma.invitation.create({ data: { kind: "ORG_INVITE", email: "soon@example.com", tokenHash: rnd(32), createdBy: owner.userId, expiresAt: new Date(Date.now() + 86_400_000) } });
    await post("/auth/login").send({ email: bob.email, authKey: rnd(32) }).expect(401); // a failed sign-in

    const o = (await as(owner).get("/admin/overview").expect(200)).body;
    expect(o.people).toEqual({ total: 5, active: 3, notJoined: 1, suspended: 1, owners: 1 });
    expect(o.connection.onlineNow).toBe(2); // owner and auditor
    expect(o.connection.signedIn24h).toBe(4);
    expect(o.twoStep).toMatchObject({ appOnly: 1, none: 2 });
    expect(o.invitations).toEqual({ open: 1, expired: 1 });
    expect(o.signIns.failed24h).toBeGreaterThanOrEqual(1);
    expect(o.roles.find((r: { name: string }) => r.name === "Auditor").members).toBe(1);
    expect(Object.keys(o.content)).toEqual(["vaults", "items", "sharedVaults", "vaultMemberships", "folderItemShares"]);

    // an auditor sees it too; someone who may not see the people does not
    expect((await as(auditor).get("/admin/overview").expect(200)).body.people.total).toBe(5);
    await as(bob).get("/admin/overview").expect(403);
    const admin = await member("admin@example.com", "admin");
    const asAdmin = (await as(admin).get("/admin/overview").expect(200)).body;
    expect(asAdmin.signIns).not.toBeNull(); // admins hold audit.read too
  });

  it("the audit log filters by who, what, result, about whom and when, in either order", async () => {
    const bob = await member("bob@example.com");
    await post("/auth/login").send({ email: bob.email, authKey: rnd(32) }).expect(401);
    await confirm(owner);
    await as(owner).write("post", `/admin/users/${bob.userId}/sessions/revoke`).expect(200);
    const q = async (query: string) => (await as(owner).get(`/audit?${query}`).expect(200)).body.events as { seq: string; action: string; actor: string | null; outcome: string; resourceLabel: string | null }[];

    expect((await q("outcome=failure")).every((e) => e.outcome === "failure")).toBe(true);
    expect((await q(`actor=${encodeURIComponent(bob.email)}`)).every((e) => e.actor === bob.email)).toBe(true);
    expect(await q("actor=nobody%40example.com")).toEqual([]);
    expect((await q("action=member.,auth.step_up")).every((e) => e.action.startsWith("member.") || e.action === "auth.step_up")).toBe(true);
    const about = await q(`resource=user:${bob.userId}`);
    expect(about[0]).toMatchObject({ action: "member.sessions_revoke", resourceLabel: bob.email });
    const newest = await q("limit=3");
    const oldest = await q("order=asc&limit=3");
    expect(BigInt(newest[0]!.seq)).toBeGreaterThan(BigInt(oldest[0]!.seq));
    expect((await q(`order=asc&after=${oldest[0]!.seq}&limit=1`))[0]!.seq).toBe(oldest[1]!.seq);
    expect(await q(`from=${new Date(Date.now() + 60_000).toISOString()}`)).toEqual([]);
    await as(owner).get(`/audit?order=asc&before=10`).expect(400);

    // the download holds what the filters show, and says which filters
    const csv = (await as(owner).get("/audit/export?outcome=failure").expect(200)).text;
    expect(csv.split("\r\n").slice(1).every((l) => l.includes('"failure"'))).toBe(true);
    expect(await prisma.auditEvent.count({ where: { action: "audit.export", detail: { path: ["filters", "outcome"], equals: "failure" } } })).toBe(1);
    expect((await as(owner).get("/audit/verify").expect(200)).body.intact).toBe(true);
  });

  it("an icon library for the organization: admins add PNGs, everyone picks them", async () => {
    const bob = await member("bob@example.com");
    const admin = await member("admin@example.com", "admin");
    const data = png(64, 64).toString("base64url");
    expect(code(await as(bob).write("post", "/icons").send({ name: "Bank", data }).expect(403))).toBe("PERMISSION_DENIED");
    const { id } = (await as(admin).write("post", "/icons").send({ name: "Bank", data }).expect(201)).body;
    expect(code(await as(admin).write("post", "/icons").send({ name: "Bank", data }).expect(409))).toBe("NAME_TAKEN");
    expect(code(await as(admin).write("post", "/icons").send({ name: "Svg", data: Buffer.from("<svg onload='x()'/>").toString("base64url") }).expect(400))).toBe("INVALID_IMAGE");
    expect(code(await as(admin).write("post", "/icons").send({ name: "Huge", data: png(300, 300).toString("base64url") }).expect(400))).toBe("INVALID_IMAGE");

    expect((await as(bob).get("/icons").expect(200)).body.icons).toEqual([expect.objectContaining({ id, name: "Bank" })]);
    const img = await as(bob).get(`/icons/${id}/image`).expect(200);
    expect(img.headers["content-type"]).toBe("image/png");
    expect(img.headers["x-content-type-options"]).toBe("nosniff");
    expect(img.headers["cache-control"]).toContain("immutable");

    await as(admin).write("patch", `/icons/${id}`).send({ name: "Banking" }).expect(200);
    await as(admin).write("delete", `/icons/${id}`).expect(204);
    await as(bob).get(`/icons/${id}/image`).expect(404);
    expect(await prisma.auditEvent.count({ where: { action: { startsWith: "icon." } } })).toBe(3);
  });

  it("sharing rules are their creator's alone, check who they are for, and remember what they shared", async () => {
    const bob = await member("bob@example.com");
    const carol = await member("carol@example.com");
    const vaultId = randomUUID();
    await as(owner).write("post", "/vaults").send({ id: vaultId, metaCt: rnd(40), envelope: rnd(100) }).expect(201);
    const item = (await as(owner).write("post", `/vaults/${vaultId}/items`).send({ id: randomUUID(), type: "login", wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1 }).expect(201)).body;
    const rule = { id: randomUUID(), vaultId, ruleCt: rnd(80), recipients: [{ userId: bob.userId, level: "read" }] };

    expect(code(await as(owner).write("post", "/share-rules").send({ ...rule, recipients: [{ userId: owner.userId, level: "read" }] }).expect(400))).toBe("INVALID_RECIPIENT");
    expect(code(await as(carol).write("post", "/share-rules").send(rule).expect(404))).toBe("NOT_FOUND"); // not her vault
    await as(owner).write("post", "/share-rules").send(rule).expect(201);
    expect((await as(owner).get("/share-rules").expect(200)).body.rules).toEqual([expect.objectContaining({ id: rule.id, revision: 1, items: [], recipients: [expect.objectContaining({ email: bob.email })] })]);
    await as(carol).get(`/share-rules/${rule.id}`).expect(404);
    expect((await as(carol).get("/share-rules").expect(200)).body.rules).toEqual([]);

    // changes are made from the latest revision
    await as(owner).write("put", `/share-rules/${rule.id}`).send({ baseRevision: 1, ruleCt: rnd(80), recipients: [{ userId: bob.userId, level: "edit" }] }).expect(200);
    expect(code(await as(owner).write("put", `/share-rules/${rule.id}`).send({ baseRevision: 1, ruleCt: rnd(80), recipients: rule.recipients }).expect(409))).toBe("REVISION_CONFLICT");

    // a sync records only live items of that vault
    const synced = (await as(owner).write("post", `/share-rules/${rule.id}/sync`).send({ added: [item.id, randomUUID()], removed: [] }).expect(200)).body;
    expect(synced.items).toBe(1);
    expect((await as(owner).get(`/share-rules/${rule.id}`).expect(200)).body).toMatchObject({ items: [item.id], lastSyncedAt: expect.any(String) });
    await as(owner).write("post", `/share-rules/${rule.id}/sync`).send({ added: [], removed: [item.id] }).expect(200);
    expect(await prisma.auditEvent.count({ where: { action: { startsWith: "share_rule." } } })).toBe(4);

    // the rule goes with its vault
    await confirm(owner);
    await as(owner).write("post", "/vaults").send({ id: randomUUID(), metaCt: rnd(40), envelope: rnd(100) }).expect(201); // not the last vault
    await as(owner).write("delete", `/vaults/${vaultId}`).expect(200);
    expect(await prisma.shareRule.count()).toBe(0);
  });

  it("template files: allowed for members by default, switchable on the Member role, blockable per person", async () => {
    const bob = await member("bob@example.com");
    const t = (s: Session, body: object) => as(s).write("post", "/template-transfers").send(body);
    await t(bob, { kind: "export", library: "personal", count: 3 }).expect(200);
    await t(bob, { kind: "import", library: "personal", count: 1 }).expect(200);
    expect(code(await t(bob, { kind: "import", library: "organization", count: 1 }).expect(403))).toBe("PERMISSION_DENIED"); // needs org_template.manage
    expect(await prisma.auditEvent.count({ where: { action: "template.export", detail: { path: ["count"], equals: 3 } } })).toBe(1);

    // the organization takes exports out of the Member role; it stays out after a restart
    const memberRole = (await as(owner).get("/roles").expect(200)).body.roles.find((r: { key: string }) => r.key === "member");
    expect(memberRole.editable).toEqual(expect.arrayContaining(["templates.export", "templates.import"]));
    await confirm(owner);
    await as(owner).write("patch", `/roles/${memberRole.id}`).send({ permissions: memberRole.permissions.filter((p: string) => p !== "templates.export") }).expect(200);
    await t(bob, { kind: "export", library: "personal", count: 1 }).expect(403);
    // the roles are re-synced at every start: the choice stays
    const { RbacService } = await import("../src/rbac/rbac.service");
    await app.get(RbacService).ensureOrgRoles(orgId);
    await t(bob, { kind: "export", library: "personal", count: 1 }).expect(403);

    // a person's deny rule blocks imports for that person only
    await prisma.grant.create({ data: { userId: bob.userId, permission: "templates.import", effect: "DENY", scopeType: "organization", scopeId: orgId } });
    await t(bob, { kind: "import", library: "personal", count: 1 }).expect(403);
    await t(owner, { kind: "import", library: "organization", count: 1 }).expect(200);
  });
});
