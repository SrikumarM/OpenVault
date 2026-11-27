import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  DEFAULT_KDF,
  createAccount,
  decodePayload,
  deriveLoginAuthKey,
  fromB64u,
  newAccountPassword,
  recoverAccountKey,
  rewrapForNewPassphrase,
  recoveryAuthKeyFor,
  rewrapForNewPassword,
  sealOrgName,
  unlockAccount,
  type CreatedAccount,
} from "@pm/crypto";
import request from "supertest";
import { AuditService } from "../src/audit/audit.service";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  cookie: string[];
  csrf: string;
}

describe("user lifecycle: registration methods, step-up, password change, recovery", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const authed = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    send: (m: "post" | "put" | "delete", p: string) =>
      http()[m](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });

  /** Registers with throwaway key material (fast) and returns the auth key so the test can log in. */
  async function register(email: string, token?: string) {
    const km = keyMaterial(email);
    const { orgNameCt: _setupOnly, ...regBody } = km; // org name is only part of first-run setup
    const res = await post("/auth/register").send({ ...regBody, ...(token ? { token } : {}) });
    return { res, km };
  }
  async function login(email: string, authKey: string): Promise<Session> {
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken };
  }
  async function setupOwner(email = "owner@example.com") {
    const km = keyMaterial(email);
    await post("/setup").send(km).expect(201);
    return { km, session: await login(email, km.authKey) };
  }
  const stepUp = (s: Session, authKey: string) => authed(s).send("post", "/auth/step-up").send({ authKey });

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

  describe("registration settings and step-up", () => {
    it("requires a fresh step-up to change who can register, and audits the change", async () => {
      const { km, session } = await setupOwner();
      expect((await authed(session).get("/settings/registration").expect(200)).body.methods).toEqual(["invite"]);

      const body = { methods: ["invite", "admin_created"] };
      const first = await authed(session).send("put", "/settings/registration").send(body).expect(403);
      expect(first.body.error.code).toBe("STEP_UP_REQUIRED");

      await stepUp(session, rnd(32)).expect(401); // wrong password does not unlock it
      await authed(session).send("put", "/settings/registration").send(body).expect(403);

      await stepUp(session, km.authKey).expect(204);
      await authed(session).send("put", "/settings/registration").send(body).expect(200);
      expect((await authed(session).get("/settings/registration")).body.methods).toEqual(["invite", "admin_created"]);

      const event = await prisma.auditEvent.findFirst({ where: { action: "settings.registration.update" } });
      expect(event?.detail).toEqual({ methods: ["invite", "admin_created"] });
    });

    it("lets the step-up lapse", async () => {
      const { km, session } = await setupOwner();
      await stepUp(session, km.authKey).expect(204);
      await prisma.session.updateMany({ data: { stepUpAt: new Date(Date.now() - 10 * 60 * 1000) } });
      const res = await authed(session).send("put", "/settings/registration").send({ methods: [] }).expect(403);
      expect(res.body.error.code).toBe("STEP_UP_REQUIRED");
    });

    it("rejects unknown methods and ordinary members", async () => {
      const { session, km } = await setupOwner();
      await stepUp(session, km.authKey).expect(204);
      await authed(session).send("put", "/settings/registration").send({ methods: ["anyone"] }).expect(400);

      const invite = (await authed(session).send("post", "/invitations").send({ email: "member@example.com" }).expect(201)).body;
      const { km: mk } = await register("member@example.com", invite.inviteToken).then((r) => ({ km: r.km }));
      const member = await login("member@example.com", mk.authKey);
      await authed(member).get("/settings/registration").expect(403);
      await authed(member).send("put", "/settings/registration").send({ methods: ["open"] }).expect(403);
      await authed(member).send("post", "/invitations").send({ email: "x@example.com" }).expect(403);
      await authed(member).send("post", "/users").send({ email: "y@example.com" }).expect(403);
    });
  });

  describe("invitations", () => {
    it("lets an invited person join, once, with a matching email", async () => {
      const { session } = await setupOwner();
      const invite = (await authed(session).send("post", "/invitations").send({ email: "new@example.com" }).expect(201)).body;
      expect(invite.inviteToken).toHaveLength(43);

      expect((await register("other@example.com", invite.inviteToken)).res.status).toBe(400); // wrong email
      const ok = await register("new@example.com", invite.inviteToken);
      expect(ok.res.status).toBe(201);
      await login("new@example.com", ok.km.authKey);

      expect((await register("new@example.com", invite.inviteToken)).res.status).toBe(400); // single use
      const row = await prisma.invitation.findFirstOrThrow();
      expect(row.tokenHash).not.toBe(invite.inviteToken); // only a hash is stored
    });

    it("rejects expired, forged and malformed tokens identically", async () => {
      const { session } = await setupOwner();
      const invite = (await authed(session).send("post", "/invitations").send({ email: "new@example.com" }).expect(201)).body;
      await prisma.invitation.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
      const expired = await register("new@example.com", invite.inviteToken);
      const forged = await register("new@example.com", rnd(32));
      const malformed = await register("new@example.com", "short");
      expect(expired.res.status).toBe(400);
      expect(forged.res.status).toBe(400);
      expect(expired.res.body.error.code).toBe(forged.res.body.error.code);
      expect(malformed.res.status).toBe(400);
    });

    it("cannot invite an address that already has an account", async () => {
      const { session } = await setupOwner("owner@example.com");
      await authed(session).send("post", "/invitations").send({ email: "owner@example.com" }).expect(409);
    });
  });

  describe("admin-created accounts", () => {
    it("lets the user choose their own password; the admin never sees it", async () => {
      const { session, km } = await setupOwner();
      await authed(session).send("post", "/users").send({ email: "staff@example.com" }).expect(403); // method not enabled yet
      await stepUp(session, km.authKey).expect(204);
      await authed(session).send("put", "/settings/registration").send({ methods: ["admin_created"] }).expect(200);

      const created = (await authed(session).send("post", "/users").send({ email: "staff@example.com" }).expect(201)).body;
      const pending = await prisma.user.findUniqueOrThrow({ where: { id: created.userId } });
      expect(pending.status).toBe("PENDING_ACTIVATION");
      expect(pending.authHash).toBeNull();

      // Cannot sign in before activating, and prelogin looks like any unknown account.
      await post("/auth/login").send({ email: "staff@example.com", authKey: rnd(32) }).expect(401);

      const activated = await register("staff@example.com", created.activationToken);
      expect(activated.res.status).toBe(201);
      expect(activated.res.body.userId).toBe(created.userId);
      const staff = await login("staff@example.com", activated.km.authKey);
      await authed(staff).get("/auth/me").expect(200);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: created.userId } })).status).toBe("ACTIVE");
    });

    it("turning a method off blocks links that were already issued", async () => {
      const { session, km } = await setupOwner();
      await stepUp(session, km.authKey).expect(204);
      await authed(session).send("put", "/settings/registration").send({ methods: ["admin_created", "invite"] }).expect(200);
      const created = (await authed(session).send("post", "/users").send({ email: "staff@example.com" }).expect(201)).body;
      await authed(session).send("put", "/settings/registration").send({ methods: ["invite"] }).expect(200);
      const res = await register("staff@example.com", created.activationToken);
      expect(res.res.status).toBe(403);
      expect(res.res.body.error.code).toBe("REGISTRATION_DISABLED");
    });
  });

  describe("open registration", () => {
    it("is closed by default and works when enabled", async () => {
      const { session, km } = await setupOwner();
      expect((await http().get("/api/v1/auth/registration")).body).toMatchObject({ open: false });
      expect((await register("walkin@example.com")).res.status).toBe(403);

      await stepUp(session, km.authKey).expect(204);
      await authed(session).send("put", "/settings/registration").send({ methods: ["open"] }).expect(200);
      expect((await http().get("/api/v1/auth/registration")).body).toMatchObject({ open: true });

      const ok = await register("walkin@example.com");
      expect(ok.res.status).toBe(201);
      await login("walkin@example.com", ok.km.authKey);
      expect((await register("walkin@example.com")).res.status).toBe(409);
    });

    it("is unavailable before setup", async () => {
      expect((await register("early@example.com")).res.status).toBe(403);
    });
  });

  describe("administrators cannot read private vaults", () => {
    it("an organization owner gets 404 on a member's vault", async () => {
      const { session: owner } = await setupOwner();
      const invite = (await authed(owner).send("post", "/invitations").send({ email: "member@example.com" }).expect(201)).body;
      const reg = await register("member@example.com", invite.inviteToken);
      const member = await login("member@example.com", reg.km.authKey);

      const vaultId = randomUUID();
      await authed(member).send("post", "/vaults").send({ id: vaultId, metaCt: rnd(40), envelope: rnd(100) }).expect(201);
      await authed(owner).get(`/vaults/${vaultId}/changes`).expect(404);
      await authed(owner)
        .send("post", `/vaults/${vaultId}/items`)
        .send({ id: randomUUID(), type: "login", wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1 })
        .expect(404);
    });
  });

  describe("password change (real client crypto)", () => {
    const email = "owner@example.com";
    const oldPw = "old master password";
    const newPw = "new master password";
    let acct: CreatedAccount;
    let session: Session;

    beforeEach(async () => {
      acct = await createAccount(oldPw, DEFAULT_KDF);
      const orgNameCt = await sealOrgName(acct.unlocked.accountKey, "Home");
      await post("/setup").send({ email, orgNameCt, ...acct.material }).expect(201);
      session = await login(email, acct.material.authKey);
    }, 30_000);

    it("re-wraps the account key, revokes every session and keeps vault data readable", async () => {
      const other = await login(email, acct.material.authKey); // a second device
      const next = await rewrapForNewPassword(acct.unlocked.accountKey, newPw, DEFAULT_KDF);

      await authed(session)
        .send("post", "/auth/password/change")
        .send({ ...next, currentAuthKey: rnd(32) })
        .expect(401); // must prove knowledge of the current password
      await authed(session)
        .send("post", "/auth/password/change")
        .send({ ...next, currentAuthKey: acct.material.authKey })
        .expect(204);

      await authed(session).get("/auth/me").expect(401);
      await authed(other).get("/auth/me").expect(401);
      await post("/auth/login").send({ email, authKey: acct.material.authKey }).expect(401);

      const pre = (await post("/auth/prelogin").send({ email }).expect(200)).body;
      const login2 = await post("/auth/login")
        .send({ email, authKey: await deriveLoginAuthKey(newPw, pre.kdfSalt, pre.kdfParams) })
        .expect(200);
      const unlocked = await unlockAccount(newPw, login2.body.keys);
      expect(Buffer.from(unlocked.accountKey).equals(Buffer.from(acct.unlocked.accountKey))).toBe(true);
      await expect(unlockAccount(oldPw, login2.body.keys)).rejects.toThrow();
    }, 60_000);
  });

  describe("account password and vault passphrase (real client crypto)", () => {
    const email = "owner@example.com";

    it("a new account with a passphrase: the password signs in, only the passphrase unlocks", async () => {
      const acct = await createAccount("account pw 1", DEFAULT_KDF, "vault passphrase 1");
      await post("/setup").send({ email, orgNameCt: await sealOrgName(acct.unlocked.accountKey, "Home"), ...acct.material }).expect(201);
      const res = await post("/auth/login").send({ email, authKey: acct.material.authKey }).expect(200);
      expect(res.body.keys.vaultKdfSalt).toBe(acct.material.vaultKdfSalt);
      await expect(unlockAccount("account pw 1", res.body.keys)).rejects.toThrow();
      expect(Buffer.from((await unlockAccount("vault passphrase 1", res.body.keys)).accountKey).equals(Buffer.from(acct.unlocked.accountKey))).toBe(true);
      const session = await login(email, acct.material.authKey);
      expect((await authed(session).get("/auth/keys").expect(200)).body.vaultKdfSalt).toBe(acct.material.vaultKdfSalt);
      // half a passphrase is refused
      await post("/auth/register").send({ ...keyMaterial("x@example.com"), vaultKdfSalt: acct.material.vaultKdfSalt }).expect((r) => expect([400, 403]).toContain(r.status));
    }, 60_000);

    it("changing the account password of a one-secret account keeps the old one as the vault passphrase", async () => {
      const acct = await createAccount("old secret", DEFAULT_KDF);
      await post("/setup").send({ email, orgNameCt: await sealOrgName(acct.unlocked.accountKey, "Home"), ...acct.material }).expect(201);
      const session = await login(email, acct.material.authKey);
      const next = await newAccountPassword("new account pw", DEFAULT_KDF);
      await authed(session).send("post", "/auth/account-password/change").send({ ...next, currentAuthKey: rnd(32) }).expect(401);
      await authed(session).send("post", "/auth/account-password/change").send({ ...next, currentAuthKey: acct.material.authKey }).expect(204);
      await authed(session).get("/auth/me").expect(401); // signed out everywhere

      const res = await post("/auth/login").send({ email, authKey: next.authKey }).expect(200);
      expect(res.body.keys.vaultKdfSalt).toBe(acct.material.kdfSalt);
      expect(Buffer.from((await unlockAccount("old secret", res.body.keys)).accountKey).equals(Buffer.from(acct.unlocked.accountKey))).toBe(true);
      await expect(unlockAccount("new account pw", res.body.keys)).rejects.toThrow();
    }, 60_000);

    it("a new passphrase needs a fresh account-password check and leaves sign-in alone", async () => {
      const acct = await createAccount("account pw 1", DEFAULT_KDF, "vault passphrase 1");
      await post("/setup").send({ email, orgNameCt: await sealOrgName(acct.unlocked.accountKey, "Home"), ...acct.material }).expect(201);
      const session = await login(email, acct.material.authKey);
      const pp = await rewrapForNewPassphrase(acct.unlocked.accountKey, "vault passphrase 2", DEFAULT_KDF);
      expect((await authed(session).send("post", "/auth/passphrase/change").send(pp).expect(403)).body.error.code).toBe("STEP_UP_REQUIRED");
      await stepUp(session, acct.material.authKey).expect(204);
      await authed(session).send("post", "/auth/passphrase/change").send(pp).expect(204);
      await authed(session).get("/auth/me").expect(200); // still signed in

      const keys = (await authed(session).get("/auth/keys").expect(200)).body;
      await expect(unlockAccount("vault passphrase 1", keys)).rejects.toThrow();
      expect(Buffer.from((await unlockAccount("vault passphrase 2", keys)).accountKey).equals(Buffer.from(acct.unlocked.accountKey))).toBe(true);
      await post("/auth/login").send({ email, authKey: acct.material.authKey }).expect(200);
      expect(await prisma.notification.count({ where: { kind: "security.passphrase_changed" } })).toBe(1);
    }, 60_000);
  });

  describe("recovery (real client crypto)", () => {
    const email = "owner@example.com";
    let acct: CreatedAccount;

    beforeEach(async () => {
      acct = await createAccount("lost password", DEFAULT_KDF);
      const orgNameCt = await sealOrgName(acct.unlocked.accountKey, "Home");
      await post("/setup").send({ email, orgNameCt, ...acct.material }).expect(201);
    }, 30_000);

    it("resets the password with the Recovery Key, keeps the account key, and signs everyone out", async () => {
      const session = await login(email, acct.material.authKey);

      const start = (await post("/auth/recover/start").send({ email }).expect(200)).body;
      const accountKey = await recoverAccountKey(acct.recoveryKey, start.recoveryEnvelope);
      expect(Buffer.from(accountKey).equals(Buffer.from(acct.unlocked.accountKey))).toBe(true);

      const next = await rewrapForNewPassword(accountKey, "brand new password", DEFAULT_KDF);
      await post("/auth/recover/complete")
        .send({ email, recoveryAuthKey: await recoveryAuthKeyFor(acct.recoveryKey), ...next })
        .expect(204);

      await authed(session).get("/auth/me").expect(401);
      await post("/auth/login").send({ email, authKey: acct.material.authKey }).expect(401);
      const login2 = await post("/auth/login").send({ email, authKey: next.authKey }).expect(200);
      const unlocked = await unlockAccount("brand new password", login2.body.keys);
      expect(Buffer.from(unlocked.accountKey).equals(Buffer.from(accountKey))).toBe(true);
    }, 60_000);

    it("refuses a wrong Recovery Key, and an attacker who only knows the email", async () => {
      const next = await rewrapForNewPassword(acct.unlocked.accountKey, "attacker password", DEFAULT_KDF);
      await post("/auth/recover/complete")
        .send({ email, recoveryAuthKey: rnd(32), ...next })
        .expect(401);
      // The old password still works.
      await post("/auth/login").send({ email, authKey: acct.material.authKey }).expect(200);
    }, 60_000);

    it("does not reveal whether an email exists", async () => {
      const real = (await post("/auth/recover/start").send({ email }).expect(200)).body;
      const fake = (await post("/auth/recover/start").send({ email: "nobody@example.com" }).expect(200)).body;
      const again = (await post("/auth/recover/start").send({ email: "nobody@example.com" }).expect(200)).body;
      expect(Object.keys(fake)).toEqual(Object.keys(real));
      expect(fake).toEqual(again);
      // The fake must look like a real envelope: same encoding, kid and field sizes.
      const shape = (s: string) => {
        const p = decodePayload(s);
        return { ...p, nonce: fromB64u(p.nonce).length, ct: fromB64u(p.ct).length, length: s.length };
      };
      expect(shape(fake.recoveryEnvelope)).toEqual(shape(real.recoveryEnvelope));
      await expect(recoverAccountKey(acct.recoveryKey, fake.recoveryEnvelope)).rejects.toThrow();
      await post("/auth/recover/complete")
        .send({ email: "nobody@example.com", recoveryAuthKey: rnd(32), kdfSalt: rnd(16), kdfParams: DEFAULT_KDF, authKey: rnd(32), wrappedAccountKey: rnd(60) })
        .expect(401);
    }, 60_000);

    it("rate limits repeated recovery attempts", async () => {
      const next = await rewrapForNewPassword(acct.unlocked.accountKey, "x", { alg: "argon2id", m: 65536, t: 3, p: 1 });
      const statuses: number[] = [];
      for (let i = 0; i < 7; i++) {
        statuses.push((await post("/auth/recover/complete").send({ email, recoveryAuthKey: rnd(32), ...next })).status);
      }
      expect(statuses.slice(0, 5).every((s) => s === 401)).toBe(true);
      expect(statuses.slice(5)).toEqual([429, 429]);
    }, 60_000);
  });

  it("keeps the audit chain valid across all lifecycle events", async () => {
    const { session, km } = await setupOwner();
    await stepUp(session, km.authKey).expect(204);
    await authed(session).send("put", "/settings/registration").send({ methods: ["invite", "open"] }).expect(200);
    await authed(session).send("post", "/invitations").send({ email: "a@example.com" }).expect(201);
    expect(await app.get(AuditService).verify()).toBeNull();
  });
});
