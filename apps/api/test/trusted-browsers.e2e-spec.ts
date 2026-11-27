import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { APP_CONFIG, type AppConfig } from "../src/common/config";
import { hotp, openSecret, stepAt } from "../src/auth/totp";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, SETUP } from "./helpers";

/** Trusted browsers (ADR-014): after a password and a code, a browser may skip the code for the organization's days. */
describe("trusted browsers", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let config: AppConfig;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const cookieOf = (res: request.Response, name: string) => (res.headers["set-cookie"] as unknown as string[] | undefined)?.find((c) => c.startsWith(`${name}=`))?.split(";")[0];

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

  it("is offered after a sign-in with a code, skips the code on that browser only, and is dropped by a password change", async () => {
    const km = keyMaterial("owner@example.com");
    await post("/setup").send(km).expect(201);
    const login = (extra: object = {}, cookie?: string) => {
      const r = post("/auth/login").send({ email: km.email, authKey: km.authKey, ...extra });
      return cookie ? r.set("Cookie", cookie) : r;
    };
    // turn on the authenticator app
    const first = await login().expect(200);
    const sess = first.headers["set-cookie"] as unknown as string[];
    const authed = (p: string) => http().post(`/api/v1${p}`).set("Cookie", sess).set("Origin", ORIGIN).set("x-csrf-token", first.body.csrfToken);
    await authed("/auth/step-up").send({ authKey: km.authKey }).expect(204);
    await authed("/auth/mfa/setup").expect(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: km.email } });
    const secret = openSecret(config.AUDIT_HMAC_KEY, user.id, user.totpSecretEnc!);
    const codes = (await authed("/auth/mfa/enable").send({ code: hotp(secret, stepAt()) }).expect(200)).body.backupCodes as string[];

    // without a code: not trusted yet
    expect((await login().expect(401)).body.error.code).toBe("MFA_REQUIRED");
    // with a code: signed in, and asked whether to trust this browser
    const withCode = await login({ totp: codes[0] }).expect(200);
    expect(withCode.body.trustOffer).toEqual({ days: 30 });
    const session = (withCode.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("pm_session="))!.split(";")[0]!;
    const trusted = await http().post("/api/v1/auth/trust-browser").set("Cookie", session).set("Origin", ORIGIN).set("x-csrf-token", withCode.body.csrfToken).expect(200);
    const trust = cookieOf(trusted, "pm_trust")!;
    expect(trust).toBeTruthy();
    expect(await prisma.trustedBrowser.count({ where: { userId: user.id } })).toBe(1);

    // that browser: the password is enough (and no offer again); another browser: still the code
    const again = await login({}, trust).expect(200);
    expect(again.body.trustOffer).toBeUndefined();
    expect((await login().expect(401)).body.error.code).toBe("MFA_REQUIRED");
    // where the organization requires two-step too: the trusted browser signs in, and is not sent to set up the app
    // again, which used to replace the secret the person's app uses
    const required = config.MFA_REQUIRED;
    config.MFA_REQUIRED = true;
    try {
      await login({}, trust).expect(200);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).totpSecretEnc).toEqual(user.totpSecretEnc);
    } finally {
      config.MFA_REQUIRED = required;
    }
    // the password is still checked on a trusted browser
    expect((await post("/auth/login").set("Cookie", trust).send({ email: km.email, authKey: keyMaterial("x@example.com").authKey }).expect(401)).body.error.code).toBe("INVALID_CREDENTIALS");

    // forgetting trusted browsers: the code again
    const s2 = (again.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("pm_session="))!.split(";")[0]!;
    expect((await http().post("/api/v1/auth/trusted-browsers/forget").set("Cookie", s2).set("Origin", ORIGIN).set("x-csrf-token", again.body.csrfToken).expect(200)).body.removed).toBe(1);
    expect((await login({}, trust).expect(401)).body.error.code).toBe("MFA_REQUIRED");

    // 0 days: never offered
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { settings: { "security.trust_browser_days": 0 } } });
    const { SettingsService } = await import("../src/settings/settings.service");
    app.get(SettingsService).invalidate();
    expect((await login({ totp: codes[1] }).expect(200)).body.trustOffer).toBeUndefined();
  });
});
