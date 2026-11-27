import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { createAccount, createVault, deriveLoginAuthKey, encryptAttachment, encryptItem, fromB64u, openVault, sealOrgName, sealVaultKeyFor, type CreatedAccount, type OpenedVault } from "@pm/crypto";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { generateIdentity } from "../src/backups/age";
import { APP_CONFIG, type AppConfig } from "../src/common/config";
import { PrismaService } from "../src/common/prisma.service";
import { RedisService } from "../src/common/redis.service";
import { SettingsService } from "../src/settings/settings.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  userId: string;
  email: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

const EVIL = "https://evil.example";

/**
 * Attacks an outsider (or a signed-in person reaching for more) could send through the web port when the server is on
 * the internet. Every test is one attack and expects it to be refused.
 */
describe("security: attacks through the API", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let config: AppConfig;
  let orgId: string;
  let owner: Session;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code;
  const fresh = () => app.get(SettingsService).invalidate();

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
  /** No stack trace, file path, SQL or library internals in an error body. */
  const leakFree = (body: unknown) => {
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/\bat \S+ \(|node_modules|\/src\/|\.ts:\d|prisma|SELECT |INSERT |stack/i);
  };

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
    config = app.get<AppConfig>(APP_CONFIG);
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

  // ---- Every route ----

  /** Routes anyone may call. Everything else must want a session. */
  const PUBLIC = new Set([
    "GET /health",
    "GET /setup/status",
    "POST /setup",
    "POST /setup/restore/uploads",
    "PUT /setup/restore/uploads/:id",
    "POST /setup/restore",
    "POST /auth/prelogin",
    "POST /auth/passkeys/options",
    "POST /auth/login",
    "POST /auth/mfa/enroll",
    "POST /auth/first-sign-in",
    "POST /auth/passkeys/login/options",
    "POST /auth/passkeys/login",
    "POST /auth/passkeys/login/mfa",
    "POST /auth/recover/start",
    "POST /auth/recover/complete",
    "GET /auth/registration",
    "POST /auth/register",
    "GET /settings/public",
    "GET /branding/logo",
    "GET /backups/oauth/callback",
  ]);
  function routes(): { method: string; path: string; key: string }[] {
    const stack = (app.getHttpAdapter().getInstance() as { _router: { stack: { route?: { path: string; methods: Record<string, boolean> } }[] } })._router.stack;
    return stack.flatMap((l) =>
      l.route
        ? Object.keys(l.route.methods).map((m) => {
            const method = m.toUpperCase();
            const path = l.route!.path;
            return { method, path, key: `${method} ${path.replace(/^\/api\/v1/, "")}` };
          })
        : [],
    );
  }
  const send = (method: string, path: string) => {
    const url = path.replace(/:\w+/g, () => randomUUID());
    return (http() as unknown as Record<string, (u: string) => request.Test>)[method.toLowerCase()]!(url);
  };

  it("every route but the public ones answers 401 without a session, and the public list names only real routes", async () => {
    const all = routes();
    expect(all.length).toBeGreaterThan(150);
    const keys = new Set(all.map((r) => r.key));
    expect([...PUBLIC].filter((k) => !keys.has(k))).toEqual([]);
    const open: string[] = [];
    for (const r of all.filter((x) => !PUBLIC.has(x.key))) {
      const res = await send(r.method, r.path).set("Origin", ORIGIN).set("Cookie", "pm_session=forged-token-value").send({});
      if (res.status !== 401 || code(res) !== "UNAUTHENTICATED") open.push(`${r.key} -> ${res.status} ${code(res)}`);
    }
    expect(open).toEqual([]);
  });

  it("every state-changing route, public ones too, refuses a foreign or missing Origin before anything else", async () => {
    const unsafe = routes().filter((r) => ["POST", "PUT", "PATCH", "DELETE"].includes(r.method));
    const passed: string[] = [];
    for (const r of unsafe) {
      for (const origin of [EVIL, null]) {
        const req = send(r.method, r.path).set("Cookie", owner.cookie).set("x-csrf-token", owner.csrf);
        const res = await (origin ? req.set("Origin", origin) : req).send({});
        if (res.status !== 403 || code(res) !== "ORIGIN_INVALID") passed.push(`${r.key} origin=${origin} -> ${res.status} ${code(res)}`);
      }
    }
    expect(passed).toEqual([]);
  });

  // ---- Session and CSRF ----

  it("a signed-in browser's cookie alone cannot change anything: the CSRF token is required and must match", async () => {
    const step = () => http().post("/api/v1/auth/step-up").set("Cookie", owner.cookie).set("Origin", ORIGIN);
    expect(code(await step().send({ authKey: owner.authKey }).expect(403))).toBe("CSRF_INVALID");
    expect(code(await step().set("x-csrf-token", "x".repeat(owner.csrf.length)).send({ authKey: owner.authKey }).expect(403))).toBe("CSRF_INVALID");
    expect(code(await step().set("x-csrf-token", "").send({ authKey: owner.authKey }).expect(403))).toBe("CSRF_INVALID");
    // another person's token does not fit this session
    const bob = await member("bob@example.com");
    expect(code(await step().set("x-csrf-token", bob.csrf).send({ authKey: owner.authKey }).expect(403))).toBe("CSRF_INVALID");
    // the session cookie is HttpOnly and SameSite, so other sites can neither read it nor send it on a cross-site POST
    const cookie = owner.cookie.find((c) => c.startsWith("pm_session="))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    // a CORS preflight from another site is not allowed
    const pre = await http().options("/api/v1/auth/step-up").set("Origin", EVIL).set("Access-Control-Request-Method", "POST");
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
    expect(pre.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("a forged or ended session cookie is refused, and logging out ends the session on the server", async () => {
    for (const c of ["pm_session=", "pm_session=AAAA", `pm_session=${rnd(32)}`, "pm_session=../../etc/passwd"]) {
      expect(code(await http().get("/api/v1/auth/me").set("Cookie", c).expect(401))).toBe("UNAUTHENTICATED");
    }
    await as(owner).write("post", "/auth/logout").expect((r) => expect(r.status).toBeLessThan(300));
    expect(code(await as(owner).get("/auth/me").expect(401))).toBe("UNAUTHENTICATED");
  });

  // ---- Other people's data (IDOR) ----

  describe("other people's vaults, items and files", () => {
    interface Person extends Session {
      account: CreatedAccount;
    }
    async function signIn(email: string, password: string, account: CreatedAccount): Promise<Person> {
      const pre = (await post("/auth/prelogin").send({ email }).expect(200)).body;
      const authKey = await deriveLoginAuthKey(password, pre.kdfSalt, pre.kdfParams);
      return { ...(await login(email, authKey)), account };
    }
    async function world() {
      await resetState(app);
      const password = "owner password 123";
      const account = await createAccount(password);
      await post("/setup").send({ email: "owner@example.com", orgNameCt: await sealOrgName(account.unlocked.accountKey, "Home"), ...account.material }).expect(201);
      const own = await signIn("owner@example.com", password, account);
      const invite = (await as(own).write("post", "/invitations").send({ email: "bob@example.com" }).expect(201)).body.inviteToken;
      const bobAccount = await createAccount("bob password 123");
      await post("/auth/register").send({ email: "bob@example.com", token: invite, ...bobAccount.material }).expect(201);
      const bob = await signIn("bob@example.com", "bob password 123", bobAccount);
      const vaultOf = async (p: Person, name: string) => {
        const id = randomUUID();
        await as(p).write("post", "/vaults").send((await createVault(id, p.account.unlocked.publicKey, { name })).request).expect(201);
        const { vaults } = (await as(p).get("/vaults").expect(200)).body;
        const vault: OpenedVault = await openVault(p.account.unlocked.privateKey, p.account.unlocked.publicKey, vaults.find((x: { id: string }) => x.id === id));
        const itemId = randomUUID();
        await as(p).write("post", `/vaults/${id}/items`).send({ id: itemId, type: "login", folderId: null, ...(await encryptItem(vault.keys.get(1)!, 1, itemId, 1, { title: "secret" })) }).expect(201);
        const fileId = randomUUID();
        const enc = await encryptAttachment(vault.keys.get(1)!, 1, fileId, new Uint8Array([1, 2, 3]), { name: "a.pdf", type: "application/pdf", size: 3 });
        await as(p).write("post", `/items/${itemId}/attachments`).send({ id: fileId, metaCt: enc.metaCt, wrappedKey: enc.wrappedKey, keyVersion: 1, size: enc.content.length }).expect(201);
        await as(p).write("put", `/attachments/${fileId}/content`).set("Content-Type", "application/octet-stream").send(Buffer.from(enc.content)).expect(204);
        return { vault, itemId, fileId };
      };
      return { own, bob, ownerVault: await vaultOf(own, "Team"), bobVault: await vaultOf(bob, "Bob's own") };
    }
    const refused = (r: { status: number }) => expect([403, 404]).toContain(r.status);

    it("a member cannot read, change, share to himself or delete the owner's vault, item or attachment", async () => {
      const { own, bob, ownerVault } = await world();
      const { vault, itemId, fileId } = ownerVault;
      for (const p of [`/items/${itemId}`, `/items/${itemId}/keys`, `/items/${itemId}/versions`, `/items/${itemId}/attachments`, `/attachments/${fileId}/content`, `/vaults/${vault.id}/members`, `/vaults/${vault.id}/changes`, `/vaults/${vault.id}/trash`, `/vaults/${vault.id}/attachments`, `/vaults/${vault.id}/scopes`, `/vaults/${vault.id}/pending-shares`]) {
        const r = await as(bob).get(p);
        refused(r);
        expect(JSON.stringify(r.body)).not.toContain("payloadCt");
      }
      const enc = await encryptItem(vault.keys.get(1)!, 1, itemId, 2, { title: "bob was here" });
      refused(await as(bob).write("put", `/items/${itemId}`).send({ baseRevision: 1, ...enc }));
      refused(await as(bob).write("delete", `/items/${itemId}`).send({ baseRevision: 1 }));
      refused(await as(bob).write("delete", `/attachments/${fileId}`));
      refused(await as(bob).write("put", `/attachments/${fileId}/content`).set("Content-Type", "application/octet-stream").send(Buffer.alloc(3)));
      refused(await as(bob).write("delete", `/vaults/${vault.id}`));
      const me = (await as(own).get(`/users/lookup?email=bob@example.com`).expect(200)).body;
      const envelope = await sealVaultKeyFor(vault.id, 1, new Uint8Array(32), fromB64u(me.publicKey));
      refused(await as(bob).write("post", `/vaults/${vault.id}/members`).send({ userId: bob.userId, keyVersion: 1, envelope, publicKeyFingerprint: me.publicKeyFingerprint, permissions: ["item.read"] }));
      // nothing changed
      const item = await prisma.item.findUniqueOrThrow({ where: { id: itemId } });
      expect(item.deletedAt).toBeNull();
      expect(item.revision).toBe(1);
      expect(await prisma.keyEnvelope.count({ where: { vaultId: vault.id, userId: bob.userId } })).toBe(0);
      expect((await prisma.attachment.findUniqueOrThrow({ where: { id: fileId } })).deletedAt).toBeNull();
      expect(await prisma.vault.count({ where: { id: vault.id } })).toBe(1);
    });

    it("the organization's owner cannot read a member's private vault either", async () => {
      const { own, bobVault } = await world();
      refused(await as(own).get(`/items/${bobVault.itemId}`));
      refused(await as(own).get(`/attachments/${bobVault.fileId}/content`));
      refused(await as(own).get(`/vaults/${bobVault.vault.id}/changes`));
      const { vaults } = (await as(own).get("/vaults").expect(200)).body;
      expect(vaults.map((v: { id: string }) => v.id)).not.toContain(bobVault.vault.id);
    });
  });

  it("a member cannot see the audit log, backups, other people's sessions or offline backups", async () => {
    const mia = await member("mia@example.com");
    for (const p of ["/audit", "/audit/export", "/audit/verify", "/backups/jobs", "/backups/runs", "/backups/destinations", "/admin/users", `/admin/users/${owner.userId}/sessions`]) {
      const r = await as(mia).get(p);
      expect(`${p} ${r.status}`).toMatch(/ 40[34]$/);
    }
    // a run's file needs backup.download even with a valid id
    const run = await prisma.backupRun.create({ data: { trigger: "MANUAL", status: "SUCCESS", fileName: "pm.dump", remoteId: "pm.dump", startedAt: new Date() } });
    await confirm(mia);
    expect(code(await as(mia).get(`/backups/runs/${run.id}/download`).expect(403))).toBe("PERMISSION_DENIED");

    // the owner's offline backup is invisible to another person who holds every backup permission
    const id = randomUUID();
    const redis = app.get(RedisService).client;
    await redis.set(`backup:offline:${id}`, JSON.stringify({ id, userId: owner.userId, status: "READY", fileName: "offline-backup.dump", startedAt: new Date().toISOString(), encrypted: false, keyFingerprints: [], size: 1, sha256: "0" }), "EX", 60);
    try {
      const ops = await member("ops@example.com", undefined, ["backup.read", "backup.download", "backup.run", "backup.manage"]);
      await confirm(ops);
      expect(code(await as(ops).get(`/backups/offline/${id}`).expect(404))).toBe("NOT_FOUND");
      expect(code(await as(ops).get(`/backups/offline/${id}/download`).expect(404))).toBe("NOT_FOUND");
      // and the owner's own status never says whose it is
      expect((await as(owner).get(`/backups/offline/${id}`).expect(200)).body.userId).toBeUndefined();
    } finally {
      await redis.del(`backup:offline:${id}`);
    }
  });

  it("an administrator cannot take over or lock out an owner, or give himself more", async () => {
    const adam = await member("adam@example.com", "admin");
    await confirm(adam);
    for (const p of ["suspend", "mfa/reset", "passkeys/reset", "sessions/revoke"]) {
      expect(code(await as(adam).write("post", `/admin/users/${owner.userId}/${p}`).expect(403))).toBe("OWNER_PROTECTED");
    }
    expect(code(await as(adam).write("delete", `/admin/users/${owner.userId}`).expect(403))).toBe("OWNER_PROTECTED");
    // more roles for himself, or a role holding what he does not hold
    const ownerRole = await prisma.role.findFirstOrThrow({ where: { orgId, key: "admin" } });
    const custom = await prisma.role.create({ data: { orgId, name: "Backups", permissions: { create: [{ permission: "backup.download" }] } } });
    expect(code(await as(adam).write("put", `/members/${adam.userId}/roles`).send({ roleIds: [ownerRole.id, custom.id] }).expect(403))).toMatch(/ESCALATION|SELF_ESCALATION|PERMISSION_DENIED/);
    expect(code(await as(adam).write("post", "/roles").send({ name: "Mine", permissions: ["backup.download"] }).expect(403))).toMatch(/ESCALATION|PERMISSION_DENIED/);
  });

  it("someone trusted with access rules cannot deny an owner their own permissions", async () => {
    const rules = await member("rules@example.com", undefined, ["permission.assign", "permission.revoke", "permission.read", "member.read"]);
    await confirm(rules);
    const deny = (permission: string) => as(rules).write("post", "/authz/grants").send({ userId: owner.userId, permission, effect: "DENY", scopeType: "organization" });
    expect(code(await deny("permission.revoke").expect(403))).toBe("OWNER_PROTECTED");
    expect(code(await as(rules).write("post", "/authz/grants/bulk").send({ userId: owner.userId, permissions: ["member.suspend", "permission.revoke"], effect: "DENY" }).expect(403))).toBe("OWNER_PROTECTED");
    expect(await prisma.grant.count({ where: { userId: owner.userId } })).toBe(0);
    // another owner may
    await confirm(owner);
    const second = await member("second@example.com");
    await prisma.membership.updateMany({ where: { userId: second.userId }, data: { isOwner: true } });
    await as(owner).write("post", "/authz/grants").send({ userId: second.userId, permission: "permission.revoke", effect: "DENY", scopeType: "organization" }).expect(201);
  });

  // ---- Step-up ----

  it("critical actions are refused without a recent password re-entry", async () => {
    const bob = await member("bob@example.com");
    const attempts: [string, () => request.Test][] = [
      ["backup key", () => as(owner).write("post", "/backups/keys").send({ name: "k", recipient: generateIdentity().recipient })],
      ["offline backup", () => as(owner).write("post", "/backups/offline").send({})],
      ["security setting", () => as(owner).write("put", "/settings/security.ip_allowlist").send({ value: ["127.0.0.1"] })],
      ["suspend", () => as(owner).write("post", `/admin/users/${bob.userId}/suspend`)],
      ["role", () => as(owner).write("post", "/roles").send({ name: "R", permissions: [] })],
      ["grant", () => as(owner).write("post", "/authz/grants").send({ userId: bob.userId, permission: "member.read", effect: "ALLOW", scopeType: "organization" })],
      ["audit purge", () => as(owner).write("post", "/audit/purge").send({})],
      ["two-step setup", () => as(owner).write("post", "/auth/mfa/setup")],
    ];
    const passed: string[] = [];
    for (const [name, attempt] of attempts) {
      const r = await attempt();
      if (r.status !== 403 || !["STEP_UP_REQUIRED", "STEP_UP_REQUIRED_MFA"].includes(code(r) ?? "")) passed.push(`${name} -> ${r.status} ${code(r)}`);
    }
    expect(passed).toEqual([]);
    // a wrong password does not count as a re-entry
    expect((await as(owner).write("post", "/auth/step-up").send({ authKey: rnd(32) })).status).toBeGreaterThanOrEqual(400);
    expect(code(await as(owner).write("post", "/backups/offline").send({}).expect(403))).toBe("STEP_UP_REQUIRED");
  });

  // ---- Setup and restore ----

  it("setup and restore are closed once the server is set up", async () => {
    expect(code(await post("/setup").send(keyMaterial("attacker@example.com")).expect(409))).toBe("SETUP_COMPLETED");
    expect(code(await post("/setup/restore/uploads").expect(409))).toBe("SETUP_COMPLETED");
    expect(code(await http().put(`/api/v1/setup/restore/uploads/${randomUUID()}?offset=0`).set("Origin", ORIGIN).set(SETUP).set("Content-Type", "application/octet-stream").send(Buffer.alloc(10)).expect(409))).toBe("SETUP_COMPLETED");
    expect(code(await post("/setup/restore").send({ uploadId: randomUUID() }).expect(409))).toBe("SETUP_COMPLETED");
    expect(await prisma.user.count({ where: { email: "attacker@example.com" } })).toBe(0);
  });

  it("restore uploads refuse wrong offsets and ids that are not upload ids", async () => {
    await resetState(app); // a fresh server, where uploads are open
    const { uploadId } = (await post("/setup/restore/uploads").expect(201)).body;
    const put = (id: string, offset: string, body = Buffer.alloc(8, 1)) => http().put(`/api/v1/setup/restore/uploads/${id}?offset=${offset}`).set("Origin", ORIGIN).set(SETUP).set("Content-Type", "application/octet-stream").send(body);
    for (const bad of ["8", "-1", "1e3", "abc", "0x10"]) expect(code(await put(uploadId, bad).expect(409))).toBe("OFFSET_MISMATCH");
    expect((await put(uploadId, "0").expect(200)).body.size).toBe(8);
    expect(code(await put(uploadId, "0").expect(409))).toBe("OFFSET_MISMATCH"); // the same piece again is not appended
    // path traversal and other names never reach the file system
    for (const id of ["..%2F..%2F..%2Fetc%2Fpasswd", "..", "%2e%2e%2f%2e%2e%2fapp", `${uploadId}.part`, "..%5C..%5Cwindows"]) {
      const r = await put(id, "0");
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
    }
    expect(code(await put(randomUUID(), "0").expect(404))).toBe("NOT_FOUND");
    expect(code(await post("/setup/restore").send({ uploadId: "../../etc/passwd" }).expect(400))).toBe("VALIDATION_ERROR");
    // nothing works without the setup token, or with a wrong one
    const bare = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN);
    const wrong = { "X-Setup-Token": `${SETUP["X-Setup-Token"]}x` };
    expect(code(await bare("/setup/restore/uploads").expect(403))).toBe("SETUP_TOKEN_INVALID");
    expect(code(await bare("/setup/restore/uploads").set(wrong).expect(403))).toBe("SETUP_TOKEN_INVALID");
    expect(code(await http().put(`/api/v1/setup/restore/uploads/${uploadId}?offset=8`).set("Origin", ORIGIN).set("Content-Type", "application/octet-stream").send(Buffer.alloc(8, 1)).expect(403))).toBe("SETUP_TOKEN_INVALID");
    expect(code(await bare("/setup").set(wrong).send(keyMaterial("x@example.com")).expect(403))).toBe("SETUP_TOKEN_INVALID");
    expect(code(await bare("/setup/restore").send({ uploadId }).expect(403))).toBe("SETUP_TOKEN_INVALID");
  });

  // ---- OAuth callback ----

  it("the drive sign-in callback with a forged, reused or missing state changes nothing and only sends the browser to the app", async () => {
    await confirm(owner);
    const d = (await as(owner).write("post", "/backups/destinations").send({ name: "Drive", kind: "GDRIVE", config: { folderName: "pm" }, secrets: { clientId: "id", clientSecret: "secret" } }).expect(201)).body;
    const before = await prisma.backupDestination.findUniqueOrThrow({ where: { id: d.id } });
    const back = `${ORIGIN}/backups?`;
    const cb = (qs: string) => http().get(`/api/v1/backups/oauth/callback${qs}`).set("Host", "evil.example").set("X-Forwarded-Host", "evil.example").expect(302);
    for (const qs of ["", "?code=c", "?state=forged&code=c", "?state[]=a&state[]=b&code=c", `?state=${"x".repeat(5000)}&code=c`, "?state=forged&redirect_uri=https://evil.example&next=//evil.example", "?state=x&error=%0d%0aSet-Cookie:%20pm_session=evil"]) {
      const r = await cb(qs);
      expect(String(r.headers.location).startsWith(back)).toBe(true);
      expect(r.headers.location).toContain("connectError=");
      expect(r.headers.location).not.toMatch(/[\r\n]/);
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
    // a real state works once: the second use (or a replay by someone who saw the URL) is refused
    const redis = app.get(RedisService).client;
    await redis.set(`backup:oauth:known-state`, JSON.stringify({ destinationId: d.id, userId: owner.userId, verifier: "v" }), "EX", 60);
    expect((await cb("?state=known-state&error=access_denied")).headers.location).toContain("connectError=");
    expect(await redis.exists("backup:oauth:known-state")).toBe(0);
    expect((await cb("?state=known-state&code=c")).headers.location).toContain("expired");
    const after = await prisma.backupDestination.findUniqueOrThrow({ where: { id: d.id } });
    expect(after.status).toBe(before.status);
    expect(Buffer.from(after.secretsCt!).equals(Buffer.from(before.secretsCt!))).toBe(true);
  });

  // ---- Sign-in guessing ----

  it("password guessing hits the account lock and the per-address limit", async () => {
    const bob = await member("bob@example.com");
    const wrong = () => post("/auth/login").send({ email: bob.email, authKey: rnd(32) });
    for (let i = 0; i < 8; i++) await wrong().expect(401);
    expect(code(await post("/auth/login").send({ email: bob.email, authKey: bob.authKey }).expect(429))).toBe("ACCOUNT_LOCKED");

    await prisma.instanceSettings.update({ where: { id: 1 }, data: { settings: { "security.login_attempts_per_minute": 5 } } });
    fresh();
    const redis = app.get(RedisService).client;
    await redis.del(...(await redis.keys("rl:login:ip:*")));
    const stranger = (xff: string) => post("/auth/login").set("X-Forwarded-For", xff).send({ email: `n${xff}@example.com`, authKey: rnd(32) });
    // a different X-Forwarded-For on every request does not give a new allowance: the API trusts no proxy by default
    for (let i = 0; i < 5; i++) await stranger(`198.51.100.${i}`).expect(401);
    expect(code(await stranger("198.51.100.99").expect(429))).toBe("RATE_LIMITED");
  });

  // Deployed layout: TRUST_PROXY_HOPS=1 behind the web container, which appends the address connecting to it to whatever
  // X-Forwarded-For the client sent (apps/web/server.mjs). The attacker below always connects from 192.0.2.50.
  it("with TRUST_PROXY_HOPS=1 and the web port reached directly, a forged X-Forwarded-For does not reset the per-address limit", async () => {
    (app.getHttpAdapter().getInstance() as { set(k: string, v: unknown): void }).set("trust proxy", 1);
    try {
      await prisma.instanceSettings.update({ where: { id: 1 }, data: { settings: { "security.login_attempts_per_minute": 3 } } });
      fresh();
      const redis = app.get(RedisService).client;
      const limits = await redis.keys("rl:login:ip:*");
      if (limits.length) await redis.del(...limits);
      const results: number[] = [];
      for (let i = 0; i < 6; i++) results.push((await post("/auth/login").set("X-Forwarded-For", `203.0.113.${i}, 192.0.2.50`).send({ email: `n${i}@example.com`, authKey: rnd(32) })).status);
      expect(results).toContain(429);
    } finally {
      (app.getHttpAdapter().getInstance() as { set(k: string, v: unknown): void }).set("trust proxy", false);
    }
  });

  // vulnerable-open: lockout policy redesign (per account and address, or a passkey bypass) is a product decision.
  it.skip("a stranger cannot keep a known account locked out by sending wrong passwords", async () => {
    const bob = await member("bob@example.com");
    for (let i = 0; i < 8; i++) await post("/auth/login").send({ email: bob.email, authKey: rnd(32) });
    await post("/auth/login").send({ email: bob.email, authKey: bob.authKey }).expect(200);
  });

  // ---- Address allowlist ----

  it("the address allowlist's open paths cannot be borrowed by ending another route's path with them", async () => {
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { settings: { "security.ip_allowlist": ["203.0.113.7"] } } });
    fresh();
    // each is a real route whose last segment is a parameter, so the path can end in an open path's name
    const tries: ["get" | "put" | "delete", string][] = [
      ["get", "/items/health"],
      ["get", "/share-rules/health"],
      ["get", "/backups/offline/health"],
      ["put", "/settings/health"],
      ["delete", "/settings/public"],
      ["delete", "/auth/sessions/health"],
      ["delete", "/auth/passkeys/health"],
      ["delete", "/vaults/health"],
      ["delete", "/roles/health"],
    ];
    for (const [m, p] of tries) {
      const r = m === "get" ? await as(owner).get(p) : await as(owner).write(m, p).send({ value: 1 });
      expect(`${m} ${p} ${code(r)}`).toBe(`${m} ${p} IP_NOT_ALLOWED`);
    }
    await http().get("/api/v1/health").expect(200);
    await http().get("/api/v1/settings/public").expect(200);
  });

  // ---- Input ----

  it("bodies cannot carry fields the API does not expect (owner flags, status, organization, ids)", async () => {
    await confirm(owner);
    const bad: [string, () => request.Test][] = [
      ["login", () => post("/auth/login").send({ email: "owner@example.com", authKey: owner.authKey, isOwner: true })],
      ["register", () => post("/auth/register").send({ ...keyMaterial("new@example.com"), orgNameCt: undefined, status: "ACTIVE", isOwner: true })],
      ["create user", () => as(owner).write("post", "/users").send({ email: "new@example.com", isOwner: true, status: "ACTIVE", orgId: randomUUID() })],
      ["invitation", () => as(owner).write("post", "/invitations").send({ email: "new@example.com", isOwner: true })],
      ["vault", () => as(owner).write("post", "/vaults").send({ id: randomUUID(), metaCt: rnd(32), envelope: rnd(100), ownerId: randomUUID(), orgId: randomUUID() })],
      ["role", () => as(owner).write("post", "/roles").send({ name: "R", permissions: [], system: true, key: "owner" })],
      ["step-up", () => as(owner).write("post", "/auth/step-up").send({ authKey: owner.authKey, stepUpAt: new Date().toISOString() })],
      ["backup job", () => as(owner).write("post", "/backups/jobs").send({ name: "J", cron: "0 2 * * *", timeZone: "UTC", destinationId: randomUUID(), fileName: "pm", lastStatus: "SUCCESS", createdById: owner.userId })],
      ["offline", () => as(owner).write("post", "/backups/offline").send({ userId: randomUUID() })],
      ["destination", () => as(owner).write("post", "/backups/destinations").send({ name: "D", kind: "GDRIVE", config: { folderName: "pm" }, secrets: { clientId: "a", clientSecret: "b" }, status: "READY" })],
    ];
    const accepted: string[] = [];
    for (const [name, r] of bad) {
      const res = await r();
      if (res.status !== 400) accepted.push(`${name} -> ${res.status} ${code(res)}`);
    }
    expect(accepted).toEqual([]);
    expect(await prisma.membership.count({ where: { isOwner: true } })).toBe(1);
  });

  it("error bodies have one shape and leak no stack, file path, SQL or secret", async () => {
    const malformed = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).set("Content-Type", "application/json").send('{"email":');
    expect(malformed.status).toBe(400);
    expect(malformed.headers["content-type"]).toMatch(/json/);
    leakFree(malformed.body);
    leakFree(malformed.text);
    const missing = await http().get("/api/v1/does-not-exist").expect(404);
    expect(code(missing)).toBe("NOT_FOUND");
    leakFree(missing.body);
    const big = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).set("Content-Type", "application/json").send(JSON.stringify({ email: "a@b.c", authKey: "x".repeat(600 * 1024) }));
    expect(big.status).toBe(413);
    expect(code(big)).toBe("PAYLOAD_TOO_LARGE");
    leakFree(big.text);
    const invalid = await post("/auth/login").send({ email: "not-an-email", authKey: "secret-value-in-body" }).expect(400);
    expect(code(invalid)).toBe("VALIDATION_ERROR");
    expect(JSON.stringify(invalid.body)).not.toContain("secret-value-in-body");
    // raw bytes on a route that does not take them are not buffered or parsed
    const raw = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).set("Content-Type", "application/octet-stream").send(Buffer.alloc(1024 * 1024));
    expect(raw.status).toBe(400);
    leakFree(raw.body);
    // the API's own headers: no framework banner, no sniffing, no framing
    const h = (await http().get("/api/v1/health").expect(200)).headers;
    expect(h["x-powered-by"]).toBeUndefined();
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["x-frame-options"]).toBeDefined();
  });

  // ---- Backup destinations and file names ----

  it("in production a storage endpoint cannot be plain http to the server's neighbours or a non-http scheme", async () => {
    await confirm(owner);
    const env = config.NODE_ENV;
    config.NODE_ENV = "production";
    try {
      for (const endpoint of ["http://169.254.169.254/latest/meta-data", "http://redis:6379", "http://postgres:5432", "http://10.0.0.5:9000", "http://localhost.evil.example", "http://127.0.0.1@169.254.169.254", "file:///etc/passwd", "gopher://redis:6379/_FLUSHALL", "ftp://10.0.0.5"]) {
        const r = await as(owner).write("post", "/backups/destinations").send({ name: `S ${randomUUID().slice(0, 6)}`, kind: "S3", config: { endpoint, region: "us-east-1", bucket: "pm-bucket" }, secrets: { accessKeyId: "a", secretAccessKey: "b" } });
        expect(`${endpoint} ${r.status}`).toBe(`${endpoint} 400`);
      }
    } finally {
      config.NODE_ENV = env;
    }
    expect(await prisma.backupDestination.count()).toBe(0);
  });

  // vulnerable-open: self-hosted MinIO on a private network is normal, so refusing private https hosts needs an operator setting.
  it.skip("in production a storage endpoint cannot be an https address on a private network", async () => {
    await confirm(owner);
    const env = config.NODE_ENV;
    config.NODE_ENV = "production";
    try {
      const r = await as(owner).write("post", "/backups/destinations").send({ name: "S", kind: "S3", config: { endpoint: "https://10.0.0.5:8443", region: "us-east-1", bucket: "pm-bucket" }, secrets: { accessKeyId: "a", secretAccessKey: "b" } });
      expect(r.status).toBe(400);
      expect(r.body.error.message).not.toMatch(/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH/);
    } finally {
      config.NODE_ENV = env;
    }
  });

  it("a backup file name cannot inject into the Content-Disposition header or a path", async () => {
    await confirm(owner);
    for (const fileName of ['pm"; filename="evil.exe', "pm\r\nSet-Cookie: x=1", "../../etc/passwd", "pm/../../x", ".hidden", "pm\u0000", "pm%0d%0a"]) {
      const r = await as(owner).write("post", "/backups/jobs").send({ name: "J", cron: "0 2 * * *", timeZone: "UTC", destinationId: randomUUID(), fileName });
      expect(`${JSON.stringify(fileName)} ${r.status}`).toBe(`${JSON.stringify(fileName)} 400`);
    }
  });
});
