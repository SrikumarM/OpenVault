import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { AuthController } from "../src/auth/auth.controller";
import { base32, hotp, openSecret, sealSecret, stepAt } from "../src/auth/totp";
import { APP_CONFIG, type AppConfig } from "../src/common/config";
import { PrismaService } from "../src/common/prisma.service";
import { SettingsService } from "../src/settings/settings.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";
import { SoftPasskey } from "./soft-passkey";

interface S {
  cookie: string;
  csrf: string;
  id: string;
}

/**
 * Sign-in and account flows, state by state: each test is one cell of (account state x second factors x policy x
 * input) that the per-feature specs do not already cover. Several are regressions for state bugs: a branch reached
 * by the wrong state, a write that replaced state it should not, or a check on a stand-in field.
 */
describe("auth flows: state matrix", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let config: AppConfig;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code;
  const cookieOf = (res: request.Response, name: string) =>
    (res.headers["set-cookie"] as unknown as string[] | undefined)?.find((c) => c.startsWith(`${name}=`))?.split(";")[0];
  const sess = (res: request.Response): S => ({ cookie: cookieOf(res, "pm_session")!, csrf: res.body.csrfToken, id: res.body.user.id });
  const as = (s: S) => (p: string) => http().post(`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf);
  const prf = { salt: Buffer.alloc(32, 5).toString("base64url"), envelope: Buffer.alloc(80, 9).toString("base64url") };

  const km = keyMaterial("owner@example.com");
  const login = (extra: object = {}, cookie?: string) => {
    const r = post("/auth/login").send({ email: km.email, authKey: km.authKey, ...extra });
    return cookie ? r.set("Cookie", cookie) : r;
  };
  async function owner(): Promise<S> {
    await post("/setup").send(km).expect(201);
    const s = sess(await login().expect(200));
    await as(s)("/auth/step-up").send({ authKey: km.authKey }).expect(204);
    return s;
  }
  const secretOf = async (userId: string) => openSecret(config.AUDIT_HMAC_KEY, userId, (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).totpSecretEnc!);
  /** Turns the authenticator app on (the session must have stepped up). The enabling code spent the current step. */
  async function enableTotp(s: S) {
    await as(s)("/auth/mfa/setup").expect(200);
    const secret = await secretOf(s.id);
    const codes = (await as(s)("/auth/mfa/enable").send({ code: hotp(secret, stepAt()) }).expect(200)).body.backupCodes as string[];
    return { secret, codes };
  }
  async function addPasskey(s: S, device: SoftPasskey, signIn = false) {
    const options = (await as(s)("/auth/passkeys/register/options").send({ signIn }).expect(200)).body;
    await as(s)("/auth/passkeys/register/verify").send({ name: "Key", response: device.create(options, ORIGIN), ...(signIn ? { prf } : {}) }).expect(201);
  }
  async function passkeySignIn(device: SoftPasskey, status: number, cookie?: string) {
    const { challengeId, options } = (await post("/auth/passkeys/login/options").send({ email: km.email }).expect(200)).body;
    const r = post("/auth/passkeys/login").send({ challengeId, response: device.get(options, ORIGIN) });
    return (cookie ? r.set("Cookie", cookie) : r).expect(status);
  }
  /** Runs `fn` with two-step verification required, as an organization would configure it. */
  async function mfaRequired<T>(fn: () => Promise<T>): Promise<T> {
    const before = config.MFA_REQUIRED;
    config.MFA_REQUIRED = true;
    try {
      return await fn();
    } finally {
      config.MFA_REQUIRED = before;
    }
  }
  const sessionsOf = (userId: string) => prisma.session.count({ where: { userId } });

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
  });

  describe("password sign-in and the second factor", () => {
    it("a pending authenticator secret (set up, never confirmed) is not a second factor: its codes are refused", async () => {
      const s = await owner();
      await addPasskey(s, new SoftPasskey());
      await as(s)("/auth/mfa/setup").expect(200); // started, never enabled
      const pending = await secretOf(s.id);
      const need = await login().expect(401);
      expect(need.body.error.details.methods).toEqual(["passkey"]);
      // used to sign in: checkSecondFactor looked at the stored secret, not at whether the app was turned on
      expect(code(await login({ totp: hotp(pending, stepAt()) }).expect(401))).toBe("INVALID_CODE");
    });

    it("with only a pending secret and no policy, the password alone signs in and no trust is offered", async () => {
      const s = await owner();
      await as(s)("/auth/mfa/setup").expect(200);
      const pending = await secretOf(s.id);
      const res = await login({ totp: hotp(pending, stepAt()) }).expect(200);
      expect(res.body.trustOffer).toBeUndefined();
    });

    it("someone without a second factor who sends a code anyway is not offered to trust the browser", async () => {
      await post("/setup").send(km).expect(201);
      const res = await login({ totp: "123456" }).expect(200);
      expect(res.body.trustOffer).toBeUndefined();
    });
  });

  describe("trusted browsers", () => {
    it("a sign-in that skipped the code cannot trust (renew) the browser; nor can a session that signed in without one", async () => {
      const s = await owner();
      const { secret } = await enableTotp(s);
      // the session that turned the app on signed in with the password alone: no offer was made to it
      expect(code(await as(s)("/auth/trust-browser").expect(403))).toBe("TOO_LATE");

      const withCode = await login({ totp: hotp(secret, stepAt() + 1) }).expect(200);
      expect(withCode.body.trustOffer).toEqual({ days: 30 });
      const trust = cookieOf(await as(sess(withCode))("/auth/trust-browser").expect(200), "pm_trust")!;

      const trustedIn = await login({}, trust).expect(200);
      expect(trustedIn.body.trustOffer).toBeUndefined();
      // used to work for 10 minutes after any sign-in, so a trusted browser could extend its own trust forever
      expect(code(await as(sess(trustedIn))("/auth/trust-browser").set("Cookie", `${sess(trustedIn).cookie}; ${trust}`).expect(403))).toBe("TOO_LATE");
      expect(await prisma.trustedBrowser.count()).toBe(1);
    });

    it("another person's trust cookie, or one past the organization turning trust off, does not skip the code", async () => {
      const s = await owner();
      const { codes } = await enableTotp(s);
      const withCode = await login({ totp: codes[0] }).expect(200);
      const trust = cookieOf(await as(sess(withCode))("/auth/trust-browser").expect(200), "pm_trust")!;

      // a second person with an authenticator app, presenting the owner's cookie
      const bob = keyMaterial("bob@example.com");
      const invite = (await as(s)("/invitations").send({ email: bob.email }).expect(201)).body.inviteToken;
      const { orgNameCt: _o, ...bobKeys } = bob;
      const { userId } = (await post("/auth/register").send({ ...bobKeys, token: invite }).expect(201)).body;
      await prisma.user.update({ where: { id: userId }, data: { totpEnabledAt: new Date(), totpSecretEnc: sealSecret(config.AUDIT_HMAC_KEY, userId, Buffer.alloc(20, 3)) } });
      expect(code(await post("/auth/login").set("Cookie", trust).send({ email: bob.email, authKey: bob.authKey }).expect(401))).toBe("MFA_REQUIRED");

      // the organization turns trust off: the cookie stops working at once
      await prisma.instanceSettings.update({ where: { id: 1 }, data: { settings: { "security.trust_browser_days": 0 } } });
      app.get(SettingsService).invalidate();
      expect(code(await login({}, trust).expect(401))).toBe("MFA_REQUIRED");
    });
  });

  describe("two-step verification required by the organization", () => {
    it("a suspended person with the right password is told so, and no secret is created for them", async () => {
      await post("/setup").send(km).expect(201);
      await prisma.user.update({ where: { email: km.email }, data: { status: "SUSPENDED" } });
      await mfaRequired(async () => expect(code(await login().expect(403))).toBe("ACCOUNT_SUSPENDED"));
      expect((await prisma.user.findUniqueOrThrow({ where: { email: km.email } })).totpSecretEnc).toBeNull();
    });

    it("a passkey is enough: asked for it, not sent to set up an authenticator app", async () => {
      const s = await owner();
      await addPasskey(s, new SoftPasskey());
      const res = await mfaRequired(() => login().expect(401));
      expect(res.body.error).toMatchObject({ code: "MFA_REQUIRED", details: { methods: ["passkey"] } });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: s.id } })).totpSecretEnc).toBeNull();
    });

    it("set-up at sign-in shows the secret the person already started with, not a new one", async () => {
      const s = await owner();
      await as(s)("/auth/mfa/setup").expect(200);
      const pending = await secretOf(s.id);
      const res = await mfaRequired(() => login().expect(403));
      expect(res.body.error.details.secret).toBe(base32(pending));
    });

    it("an app already on is never replaced: a forged trust cookie still gets the code question", async () => {
      const s = await owner();
      await enableTotp(s);
      const before = (await prisma.user.findUniqueOrThrow({ where: { id: s.id } })).totpSecretEnc;
      const res = await mfaRequired(() => login({}, `pm_trust=${rnd(32)}`).expect(401));
      expect(code(res)).toBe("MFA_REQUIRED");
      expect((await prisma.user.findUniqueOrThrow({ where: { id: s.id } })).totpSecretEnc).toEqual(before);
    });

    it("two requests with the same ticket and code: one session, and the backup codes it returns work", async () => {
      await post("/setup").send(km).expect(201);
      await mfaRequired(async () => {
        const { ticket } = (await login().expect(403)).body.error.details;
        const user = await prisma.user.findUniqueOrThrow({ where: { email: km.email } });
        const c = hotp(await secretOf(user.id), stepAt());
        const both = await Promise.all([post("/auth/mfa/enroll").send({ ticket, code: c }), post("/auth/mfa/enroll").send({ ticket, code: c })]);
        const won = both.filter((r) => r.status === 200);
        // used to be two sessions, and the first set of backup codes was overwritten by the second
        expect(won).toHaveLength(1);
        expect(await sessionsOf(user.id)).toBe(1);
        await login({ totp: won[0]!.body.backupCodes[0] }).expect(200);
      });
    });

    it("a set-up ticket stops working once the person is suspended", async () => {
      await post("/setup").send(km).expect(201);
      await mfaRequired(async () => {
        const { ticket } = (await login().expect(403)).body.error.details;
        const user = await prisma.user.update({ where: { email: km.email }, data: { status: "SUSPENDED" } });
        expect(code(await post("/auth/mfa/enroll").send({ ticket, code: hotp(await secretOf(user.id), stepAt()) }).expect(401))).toBe("ENROLLMENT_EXPIRED");
        expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).totpEnabledAt).toBeNull();
      });
    });

    it("a temporary password leads to setting up the account first, then two-step set-up at the next sign-in", async () => {
      const s = await owner();
      await prisma.instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: ["admin_created"] } });
      const temp = { kdfSalt: rnd(16), kdfParams: km.kdfParams, authKey: rnd(32), mustChange: false };
      const { userId } = (await as(s)("/users").send({ email: "dana@example.com", temporaryPassword: temp }).expect(201)).body;
      await mfaRequired(async () => {
        const step = await post("/auth/login").send({ email: "dana@example.com", authKey: temp.authKey }).expect(403);
        expect(code(step)).toBe("PASSWORD_SETUP_REQUIRED");
        expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).totpSecretEnc).toBeNull();
        const { email: _e, orgNameCt: _o, ...mine } = keyMaterial("dana@example.com");
        await post("/auth/first-sign-in").send({ ticket: step.body.error.details.ticket, ...mine }).expect(200);
        expect(code(await post("/auth/login").send({ email: "dana@example.com", authKey: mine.authKey }).expect(403))).toBe("MFA_ENROLLMENT_REQUIRED");
      });
    });
  });

  describe("managing your authenticator app", () => {
    it("two enables with the same code: one wins, and its backup codes are the ones that work", async () => {
      const s = await owner();
      await as(s)("/auth/mfa/setup").expect(200);
      const c = hotp(await secretOf(s.id), stepAt());
      const both = await Promise.all([as(s)("/auth/mfa/enable").send({ code: c }), as(s)("/auth/mfa/enable").send({ code: c })]);
      const won = both.filter((r) => r.status === 200);
      expect(won).toHaveLength(1);
      await login({ totp: won[0]!.body.backupCodes[0] }).expect(200);
    });

    it("setup again while the app is on is refused and keeps the secret in use", async () => {
      const s = await owner();
      await enableTotp(s);
      const before = (await prisma.user.findUniqueOrThrow({ where: { id: s.id } })).totpSecretEnc;
      expect(code(await as(s)("/auth/mfa/setup").expect(400))).toBe("MFA_ALREADY_ENABLED");
      expect((await prisma.user.findUniqueOrThrow({ where: { id: s.id } })).totpSecretEnc).toEqual(before);
    });
  });

  describe("passkey sign-in followed by the authenticator code", () => {
    async function ownerWithBoth(device: SoftPasskey) {
      const s = await owner();
      await addPasskey(s, device, true);
      return { s, ...(await enableTotp(s)) };
    }

    it("asks for the code; a wrong one keeps the ticket, the right one signs in once and offers trust; trust then skips the code", async () => {
      const device = new SoftPasskey();
      const { s, secret } = await ownerWithBoth(device);
      const first = await passkeySignIn(device, 401);
      expect(first.body.error).toMatchObject({ code: "MFA_REQUIRED", details: { methods: ["totp"] } });
      const { ticket } = first.body.error.details;
      expect(code(await post("/auth/passkeys/login/mfa").send({ ticket, totp: "000000" }).expect(401))).toBe("INVALID_CODE");
      const ok = await post("/auth/passkeys/login/mfa").send({ ticket, totp: hotp(secret, stepAt() + 1) }).expect(200);
      expect(ok.body.trustOffer).toEqual({ days: 30 });
      expect(ok.body.passkey.envelope).toBe(prf.envelope);
      expect(code(await post("/auth/passkeys/login/mfa").send({ ticket, totp: hotp(secret, stepAt() + 1) }).expect(401))).toBe("TICKET_EXPIRED");

      const trust = cookieOf(await as(sess(ok))("/auth/trust-browser").expect(200), "pm_trust")!;
      const direct = await passkeySignIn(device, 200, trust);
      expect(direct.body.user.id).toBe(s.id);
    });

    it("suspended between the passkey and the code: no session", async () => {
      const device = new SoftPasskey();
      const { s, secret } = await ownerWithBoth(device);
      const { ticket } = (await passkeySignIn(device, 401)).body.error.details;
      await prisma.user.update({ where: { id: s.id }, data: { status: "SUSPENDED" } });
      const sessions = await sessionsOf(s.id);
      // used to start a session (and audit a successful sign-in) for a suspended account
      await post("/auth/passkeys/login/mfa").send({ ticket, totp: hotp(secret, stepAt() + 1) }).expect(401);
      expect(await sessionsOf(s.id)).toBe(sessions);
    });

    it("one passkey assertion with two good codes at once (app and backup) starts one session, not two", async () => {
      const device = new SoftPasskey();
      const { s, secret, codes } = await ownerWithBoth(device);
      const { ticket } = (await passkeySignIn(device, 401)).body.error.details;
      const sessions = await sessionsOf(s.id);
      const both = await Promise.all([
        post("/auth/passkeys/login/mfa").send({ ticket, totp: hotp(secret, stepAt() + 1) }),
        post("/auth/passkeys/login/mfa").send({ ticket, totp: codes[0] }),
      ]);
      expect(both.filter((r) => r.status === 200)).toHaveLength(1);
      expect(await sessionsOf(s.id)).toBe(sessions + 1);
    });

    it("a suspended person's passkey does not sign in", async () => {
      const device = new SoftPasskey();
      const s = await owner();
      await addPasskey(s, device, true);
      await prisma.user.update({ where: { id: s.id }, data: { status: "SUSPENDED" } });
      expect(code(await passkeySignIn(device, 401))).toBe("INVALID_CREDENTIALS");
    });
  });

  describe("recovery", () => {
    it("a suspended account cannot be recovered, even with the right Recovery Key; once reactivated it can", async () => {
      await post("/setup").send(km).expect(201);
      await prisma.user.update({ where: { email: km.email }, data: { status: "SUSPENDED" } });
      const body = { email: km.email, recoveryAuthKey: km.recoveryAuthKey, kdfSalt: rnd(16), kdfParams: km.kdfParams, authKey: rnd(32), wrappedAccountKey: rnd(60) };
      expect(code(await post("/auth/recover/complete").send(body).expect(401))).toBe("INVALID_CREDENTIALS");
      await prisma.user.update({ where: { email: km.email }, data: { status: "ACTIVE" } });
      await post("/auth/recover/complete").send(body).expect(204);
    });

    it("a suspended account cannot be recovered with the stand-in hash's secret, even if it were known", async () => {
      await post("/setup").send(km).expect(201);
      await prisma.user.update({ where: { email: km.email }, data: { status: "SUSPENDED" } });
      const known = rnd(32);
      const auth = app.get(AuthController) as unknown as { dummyHash: string };
      const before = auth.dummyHash;
      auth.dummyHash = await hash(known);
      try {
        const body = { email: km.email, recoveryAuthKey: known, kdfSalt: rnd(16), kdfParams: km.kdfParams, authKey: rnd(32), wrappedAccountKey: rnd(60) };
        expect(code(await post("/auth/recover/complete").send(body).expect(401))).toBe("INVALID_CREDENTIALS");
      } finally {
        auth.dummyHash = before;
      }
      // The password was not replaced: once reactivated, the original one still signs in.
      await prisma.user.update({ where: { email: km.email }, data: { status: "ACTIVE" } });
      await login().expect(200);
    });
  });

  describe("registration", () => {
    it("an activation link for an account suspended before activation does nothing, and is not spent", async () => {
      const s = await owner();
      await prisma.instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: ["admin_created"] } });
      const { userId, activationToken } = (await as(s)("/users").send({ email: "eve@example.com" }).expect(201)).body;
      await prisma.user.update({ where: { id: userId }, data: { status: "SUSPENDED" } });
      const { orgNameCt: _o, ...eve } = keyMaterial("eve@example.com");
      expect(code(await post("/auth/register").send({ ...eve, token: activationToken }).expect(400))).toBe("INVALID_TOKEN");
      expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).authHash).toBeNull();
      await prisma.user.update({ where: { id: userId }, data: { status: "PENDING_ACTIVATION" } });
      await post("/auth/register").send({ ...eve, token: activationToken }).expect(201);
    });

    it("an invitation for an address that has since signed up on its own is refused, and stays unused", async () => {
      const s = await owner();
      await prisma.instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: ["invite", "open"] } });
      const invite = (await as(s)("/invitations").send({ email: "fay@example.com" }).expect(201)).body.inviteToken;
      const { orgNameCt: _o, ...fay } = keyMaterial("fay@example.com");
      await post("/auth/register").send(fay).expect(201);
      expect(code(await post("/auth/register").send({ ...fay, token: invite }).expect(409))).toBe("EMAIL_TAKEN");
      expect(await prisma.invitation.count({ where: { email: "fay@example.com", usedAt: null } })).toBe(1);
    });
  });

  describe("escrow", () => {
    it("two administrators enabling at once: one key wins, the other is told it is already on", async () => {
      const s = await owner();
      const a = { publicKey: rnd(65), fingerprint: rnd(32) };
      const b = { publicKey: rnd(65), fingerprint: rnd(32) };
      const both = await Promise.all([as(s)("/escrow/enable").send(a), as(s)("/escrow/enable").send(b)]);
      expect(both.map((r) => r.status).sort()).toEqual([204, 409]);
      const won = both[0]!.status === 204 ? a : b;
      const org = await prisma.organization.findFirstOrThrow();
      expect(org.escrowFingerprint).toBe(won.fingerprint);
    });
  });
});
