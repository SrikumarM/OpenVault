import "reflect-metadata";
import { deflateSync } from "node:zlib";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { APP_CONFIG, type AppConfig } from "../src/common/config";
import { PrismaService } from "../src/common/prisma.service";
import { RedisService } from "../src/common/redis.service";
import { SettingsService } from "../src/settings/settings.service";
import { TrashService } from "../src/vault/trash.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  userId: string;
  email: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.alloc(height * (1 + width * 4)))), chunk("IEND", Buffer.alloc(0))]);
}

/** The organization's settings (ADR-011): who may change what, how changes are recorded, and what they do. */
describe("organization settings", () => {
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
    write: (method: "post" | "put" | "patch" | "delete", p: string, origin = ORIGIN) => http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", origin).set("x-csrf-token", s.csrf),
  });
  const confirm = (s: Session) => as(s).write("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);
  const put = (s: Session, key: string, value: unknown) => as(s).write("put", `/settings/${key}`).send({ value });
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
  const fresh = () => app.get(SettingsService).invalidate();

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

  it("the public settings need no sign-in and hold nothing secret", async () => {
    const r = await http().get("/api/v1/settings/public").expect(200);
    expect(r.body).toMatchObject({ appName: "Open Vault", theme: "auto", timeZone: "UTC", passwordMinLength: 12, clipboardSeconds: 30 });
    // font and density are each person's choice in their browser, not the organization's
    expect(r.body).not.toHaveProperty("font");
    expect(r.body).not.toHaveProperty("density");
    expect(r.body).not.toHaveProperty("ipAllowlist");
    expect(JSON.stringify(r.body)).not.toMatch(/cors|allowlist|login_attempts/i);
  });

  it("each section follows its permission, also through a person's own rules, and every change is recorded", async () => {
    const admin = await member("ada@example.com", "admin");
    const bob = await member("bob@example.com");

    // a member sees the public settings in the list but may change none of them; the security ones are hidden
    const seen = (await as(bob).get("/settings").expect(200)).body.settings as { key: string; canEdit: boolean }[];
    expect(seen.every((s) => !s.canEdit)).toBe(true);
    expect(seen.map((s) => s.key)).not.toContain("security.ip_allowlist");
    expect(code(await put(bob, "ui.app_name", "Bob's vault").expect(403))).toBe("PERMISSION_DENIED");

    // the Admin role may change the branding
    await put(admin, "ui.app_name", "Acme Vault").expect(200);
    expect((await http().get("/api/v1/settings/public").expect(200)).body.appName).toBe("Acme Vault");
    const ev = await prisma.auditEvent.findFirstOrThrow({ where: { action: "settings.update" }, orderBy: { seq: "desc" } });
    expect(ev).toMatchObject({ actorId: admin.userId, resource: "setting:ui.app_name" });
    expect(ev.detail).toMatchObject({ key: "ui.app_name", from: "Open Vault", to: "Acme Vault" });

    // a Deny rule for one admin wins over the role; an Allow rule lets one member do it
    await prisma.grant.create({ data: { userId: admin.userId, permission: "settings.branding.manage", effect: "DENY", scopeType: "organization", scopeId: orgId } });
    expect(code(await put(admin, "ui.theme", "dark").expect(403))).toBe("PERMISSION_DENIED");
    await prisma.grant.create({ data: { userId: bob.userId, permission: "settings.branding.manage", effect: "ALLOW", scopeType: "organization", scopeId: orgId } });
    await put(bob, "ui.theme", "dark").expect(200);
    expect(code(await put(owner, "ui.density", "compact").expect(404))).toBe("NOT_FOUND");

    // values are checked against the registry (the organization section also wants the password again)
    expect(code(await put(owner, "ui.theme", "purple").expect(400))).toBe("VALIDATION_ERROR");
    expect(code(await put(owner, "org.timezone", "Europe/London").expect(403))).toBe("STEP_UP_REQUIRED");
    await confirm(owner);
    await put(owner, "org.timezone", "Europe/London").expect(200);
    expect(code(await put(owner, "org.timezone", "Mars/Olympus").expect(400))).toBe("VALIDATION_ERROR");
    expect(code(await put(owner, "no.such.setting", 1).expect(404))).toBe("NOT_FOUND");

    // back to the default
    await as(owner).write("delete", "/settings/ui.app_name").expect(200);
    expect((await http().get("/api/v1/settings/public").expect(200)).body.appName).toBe("Open Vault");
    expect(await prisma.auditEvent.count({ where: { action: "settings.reset" } })).toBe(1);
  });

  it("security and retention settings need the password again", async () => {
    expect(code(await put(owner, "security.password_min_length", 16).expect(403))).toBe("STEP_UP_REQUIRED");
    await confirm(owner);
    await put(owner, "security.password_min_length", 16).expect(200);
    expect((await http().get("/api/v1/settings/public").expect(200)).body.passwordMinLength).toBe(16);
    await put(owner, "retention.trash_days", 7).expect(200);
    expect((await http().get("/api/v1/settings/public").expect(200)).body.trashDays).toBe(7);
  });

  it("the logo: an uploaded PNG or an icon from the library, served to the sign-in page", async () => {
    await http().get("/api/v1/branding/logo").expect(404);
    expect(code(await as(owner).write("post", "/settings/logo").send({ data: Buffer.from("<svg/>").toString("base64url") }).expect(400))).toBe("INVALID_IMAGE");
    expect(code(await as(owner).write("post", "/settings/logo").send({ data: png(512, 512).toString("base64url") }).expect(400))).toBe("INVALID_IMAGE");
    await as(owner).write("post", "/settings/logo").send({ data: png(128, 128).toString("base64url") }).expect(201);
    const img = await http().get("/api/v1/branding/logo").expect(200);
    expect(img.headers["content-type"]).toBe("image/png");
    expect(img.headers["x-content-type-options"]).toBe("nosniff");
    expect((await http().get("/api/v1/settings/public").expect(200)).body).toMatchObject({ logo: "upload", hasLogo: true });
    // an icon that is not in the library is refused
    expect(code(await put(owner, "ui.logo", "org:00000000-0000-4000-8000-000000000000").expect(400))).toBe("VALIDATION_ERROR");
    await put(owner, "ui.logo", "lucide:Shield").expect(200);
    await http().get("/api/v1/branding/logo").expect(404); // a built-in icon is drawn by the browser
  });

  it("allowed addresses: others are refused everywhere except health and the sign-in page's look; you cannot lock yourself out", async () => {
    await confirm(owner);
    expect(code(await put(owner, "security.ip_allowlist", ["203.0.113.0/24"]).expect(409))).toBe("WOULD_LOCK_OUT");
    expect(code(await put(owner, "security.ip_allowlist", ["not-an-address"]).expect(400))).toBe("VALIDATION_ERROR");
    await put(owner, "security.ip_allowlist", ["127.0.0.1", "::1"]).expect(200);
    await as(owner).get("/auth/me").expect(200);

    // somebody (an administrator, by the database) narrows it to an address this test does not come from
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { settings: { "security.ip_allowlist": ["203.0.113.7"] } } });
    fresh();
    expect(code(await as(owner).get("/auth/me").expect(403))).toBe("IP_NOT_ALLOWED");
    expect(code(await post("/auth/prelogin").send({ email: "owner@example.com" }).expect(403))).toBe("IP_NOT_ALLOWED");
    await http().get("/api/v1/health").expect(200);
    await http().get("/api/v1/settings/public").expect(200);
    expect(await prisma.auditEvent.count({ where: { action: "security.ip_denied" } })).toBe(1); // once a minute per address

    // the emergency switch in the environment
    const config = app.get<AppConfig>(APP_CONFIG);
    config.IP_ALLOWLIST_DISABLED = true;
    try {
      await as(owner).get("/auth/me").expect(200);
    } finally {
      config.IP_ALLOWLIST_DISABLED = false;
    }
  });

  it("other origins may call the API only when listed (CORS and the Origin check)", async () => {
    const other = "https://tools.example.com";
    const pre = () => http().options("/api/v1/auth/me").set("Origin", other).set("Access-Control-Request-Method", "GET");
    expect((await pre()).headers["access-control-allow-origin"]).toBeUndefined();
    expect(code(await as(owner).write("post", "/auth/step-up", other).send({ authKey: owner.authKey }).expect(403))).toBe("ORIGIN_INVALID");
    await confirm(owner);
    expect(code(await put(owner, "security.cors_origins", ["https://tools.example.com/path"]).expect(400))).toBe("VALIDATION_ERROR");
    await put(owner, "security.cors_origins", [other]).expect(200);
    const ok = await pre();
    expect(ok.headers["access-control-allow-origin"]).toBe(other);
    expect(ok.headers["access-control-allow-credentials"]).toBe("true");
    await as(owner).write("post", "/auth/step-up", other).send({ authKey: owner.authKey }).expect(204);
  });

  it("sign-in attempts per minute follow the setting, and an address over the limit waits for the cooling period", async () => {
    await confirm(owner);
    await put(owner, "security.login_attempts_per_minute", 5).expect(200);
    await put(owner, "security.login_block_minutes", 10).expect(200);
    const wrong = () => post("/auth/login").send({ email: "nobody@example.com", authKey: rnd(32) });
    // the owner's own sign-in at the start of this test was the first attempt of the minute
    for (let i = 0; i < 4; i++) await wrong().expect(401);
    const over = await wrong().expect(429);
    expect(code(over)).toBe("RATE_LIMITED");
    expect(over.body.error.details.retryAfter).toBe(600);
    expect(over.body.error.message).toMatch(/Try again in 10 minutes/);
    // a new minute does not help: the address is cooling down
    const redis = app.get(RedisService).client;
    await redis.del(...(await redis.keys("rl:login:ip:*")));
    expect(code(await post("/auth/login").send({ email: "owner@example.com", authKey: owner.authKey }).expect(429))).toBe("RATE_LIMITED");
    expect(await prisma.auditEvent.count({ where: { action: "auth.address_blocked" } })).toBe(1);
  });

  it("too many wrong passwords lock the account for the cooling period; an administrator can end it", async () => {
    await confirm(owner);
    await put(owner, "security.lockout_attempts", 3).expect(200);
    await put(owner, "security.lockout_minutes", 20).expect(200);
    const bob = await member("bob@example.com");
    const wrong = () => post("/auth/login").send({ email: bob.email, authKey: rnd(32) });
    for (let i = 0; i < 3; i++) await wrong().expect(401);
    // locked: even the right password waits
    const locked = await post("/auth/login").send({ email: bob.email, authKey: bob.authKey }).expect(429);
    expect(code(locked)).toBe("ACCOUNT_LOCKED");
    expect(locked.body.error.details.retryAfter).toBeGreaterThan(19 * 60);
    expect(await prisma.auditEvent.count({ where: { action: "auth.account_locked", resource: `user:${bob.userId}` } })).toBe(1);
    // the people list says so, and an administrator ends it
    const row = ((await as(owner).get("/admin/users").expect(200)).body.users as { email: string; signInLockedFor: number }[]).find((u) => u.email === bob.email)!;
    expect(row.signInLockedFor).toBeGreaterThan(0);
    await as(owner).write("post", `/admin/users/${bob.userId}/unlock-sign-in`).expect(200);
    await post("/auth/login").send({ email: bob.email, authKey: bob.authKey }).expect(200);
    // a successful sign-in starts the count again: two more wrong ones do not lock
    for (let i = 0; i < 2; i++) await wrong().expect(401);
    await post("/auth/login").send({ email: bob.email, authKey: bob.authKey }).expect(200);
    // 0 never locks an account
    await put(owner, "security.lockout_attempts", 0).expect(200);
    for (let i = 0; i < 4; i++) await wrong().expect(401);
  });

  it("retention: item history and the recycle bin follow the settings, not only the environment", async () => {
    const r = (await as(owner).get("/settings").expect(200)).body.settings as { key: string; value: unknown; fallback: unknown; changed: boolean }[];
    const config = app.get<AppConfig>(APP_CONFIG);
    expect(r.find((s) => s.key === "retention.item_history")).toMatchObject({ value: config.ITEM_HISTORY_MAX, changed: false });
    await confirm(owner);
    await put(owner, "retention.trash_days", 0).expect(200);
    expect(await app.get(TrashService).purgeExpired(new Date(Date.now() + 10 * 365 * 86_400_000))).toBe(0); // 0 keeps everything
    await put(owner, "retention.session_idle_minutes", 1).expect(200);
    await prisma.session.updateMany({ where: { userId: owner.userId }, data: { lastSeenAt: new Date(Date.now() - 2 * 60_000) } });
    expect((await as(owner).get("/auth/me").expect(401)).body.error.details?.reason).toBe("idle");
  });

  it("the people list says who is online, since when, and from where", async () => {
    const bob = await member("bob@example.com");
    await prisma.session.updateMany({ where: { userId: bob.userId }, data: { lastSeenAt: new Date(Date.now() - 60 * 60_000) } });
    const users = (await as(owner).get("/admin/users").expect(200)).body.users as { email: string; online: boolean; lastSeenAt: string | null; lastIp: string | null }[];
    const me = users.find((u) => u.email === "owner@example.com")!;
    expect(me.online).toBe(true);
    expect(me.lastSeenAt).not.toBeNull();
    expect(users.find((u) => u.email === "bob@example.com")!.online).toBe(false);
  });

  it("several extra rules are added and removed at once, with one confirmation", async () => {
    const bob = await member("bob@example.com");
    const bulk = (body: object) => as(owner).write("post", "/authz/grants/bulk").send(body);
    expect(code(await bulk({ userId: bob.userId, permissions: ["audit.read", "member.read"], effect: "DENY" }).expect(403))).toBe("STEP_UP_REQUIRED");
    await confirm(owner);
    const r = await bulk({ userId: bob.userId, permissions: ["audit.read", "member.read", "role.read"], effect: "DENY" }).expect(201);
    expect(r.body).toMatchObject({ added: 3, skipped: 0 });
    // the same again adds nothing; an unknown permission refuses the whole request
    expect((await bulk({ userId: bob.userId, permissions: ["audit.read"], effect: "DENY" }).expect(201)).body).toMatchObject({ added: 0, skipped: 1 });
    expect(code(await bulk({ userId: bob.userId, permissions: ["audit.read", "no.such"], effect: "DENY" }).expect(400))).toBe("INVALID_PERMISSION");
    expect(code(await bulk({ userId: bob.userId, permissions: ["item.read"], effect: "ALLOW" }).expect(400))).toBe("USE_SHARING");
    expect(await prisma.grant.count({ where: { userId: bob.userId } })).toBe(3);
    const ids = (await prisma.grant.findMany({ where: { userId: bob.userId }, select: { id: true } })).map((g) => g.id);
    expect((await as(owner).write("post", "/authz/grants/bulk-delete").send({ ids }).expect(200)).body.removed).toBe(3);
    expect(await prisma.grant.count({ where: { userId: bob.userId } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { action: "permission.revoke", resource: `user:${bob.userId}` } })).toBe(3);
  });

  it("an administrator sees someone's sessions and ends one of them", async () => {
    const bob = await member("bob@example.com");
    const second = await login(bob.email, bob.authKey);
    const list = (await as(owner).get(`/admin/users/${bob.userId}/sessions`).expect(200)).body.sessions as { id: string; online: boolean }[];
    expect(list).toHaveLength(2);
    expect(list.every((x) => x.online)).toBe(true);
    // the second sign-in is the newest session
    const target = (await prisma.session.findFirstOrThrow({ where: { userId: bob.userId }, orderBy: { createdAt: "desc" } })).id;
    await as(owner).write("post", `/admin/users/${bob.userId}/sessions/${target}/revoke`).expect(200);
    await as(second).get("/auth/me").expect(401);
    await as(bob).get("/auth/me").expect(200); // the other one stays
    expect(await prisma.auditEvent.count({ where: { action: "member.session_revoke" } })).toBe(1);
  });

  it("the audit log comes page by page, with how many there are", async () => {
    for (let i = 0; i < 7; i++) await put(owner, "ui.app_name", `Name ${i}`).expect(200);
    const first = (await as(owner).get("/audit?action=settings.&limit=3&page=1").expect(200)).body;
    expect(first).toMatchObject({ total: 7, page: 1, pages: 3 });
    expect(first.events).toHaveLength(3);
    const last = (await as(owner).get("/audit?action=settings.&limit=3&page=3").expect(200)).body;
    expect(last.events).toHaveLength(1);
    // past the end: the last page
    expect((await as(owner).get("/audit?action=settings.&limit=3&page=9").expect(200)).body.page).toBe(3);
    expect(code(await as(owner).get("/audit?page=1&before=5").expect(400))).toBe("VALIDATION_ERROR");
  });
});
