import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { APP_CONFIG, type AppConfig } from "../src/common/config";
import { hotp, openSecret, stepAt, verifyTotp, base32 } from "../src/auth/totp";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, SETUP } from "./helpers";

describe("totp primitives", () => {
  it("matches the RFC 6238 test vector", () => {
    const secret = Buffer.from("12345678901234567890");
    expect(hotp(secret, Math.floor(59 / 30))).toBe("287082");
    expect(base32(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
  });

  it("allows one step of drift, never a replay or a wrong code", () => {
    const secret = Buffer.from("12345678901234567890");
    const now = Date.now();
    const step = stepAt(now);
    expect(verifyTotp(secret, hotp(secret, step - 1), null, now)).toBe(step - 1);
    expect(verifyTotp(secret, hotp(secret, step - 3), null, now)).toBeNull();
    expect(verifyTotp(secret, hotp(secret, step), step, now)).toBeNull(); // already used
    expect(verifyTotp(secret, "abcdef", null, now)).toBeNull();
  });
});

describe("two-step verification", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let config: AppConfig;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);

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

  it("enrols, then requires a code at login; codes cannot be replayed; backup codes work once", async () => {
    const km = keyMaterial("owner@example.com");
    await post("/setup").send(km).expect(201);
    const login = (extra: object = {}) => post("/auth/login").send({ email: km.email, authKey: km.authKey, ...extra });

    const first = await login().expect(200);
    const cookie = first.headers["set-cookie"] as unknown as string[];
    const authed = (m: "post" | "get", p: string) => {
      const r = http()[m](`/api/v1${p}`).set("Cookie", cookie);
      return m === "post" ? r.set("Origin", ORIGIN).set("x-csrf-token", first.body.csrfToken) : r;
    };

    await authed("post", "/auth/mfa/setup").expect(403); // needs a recent password check
    await authed("post", "/auth/step-up").send({ authKey: km.authKey }).expect(204);
    const setup = (await authed("post", "/auth/mfa/setup").expect(200)).body;
    expect(setup.otpauthUri).toMatch(/^otpauth:\/\/totp\//);

    const user = await prisma.user.findUniqueOrThrow({ where: { email: km.email } });
    const secret = openSecret(config.AUDIT_HMAC_KEY, user.id, user.totpSecretEnc!);
    expect(setup.secret).toBe(base32(secret));
    expect(Buffer.from(user.totpSecretEnc!).includes(secret)).toBe(false); // encrypted at rest

    await authed("post", "/auth/mfa/enable").send({ code: "000000" }).expect(401);
    const now = stepAt();
    const enabled = (await authed("post", "/auth/mfa/enable").send({ code: hotp(secret, now) }).expect(200)).body;
    expect(enabled.backupCodes).toHaveLength(10);

    // password alone is no longer enough
    expect((await login().expect(401)).body.error.code).toBe("MFA_REQUIRED");
    expect((await login({ totp: "123456" }).expect(401)).body.error.code).toBe("INVALID_CODE");
    // the enrolment code's step is spent
    await login({ totp: hotp(secret, now) }).expect(401);
    // the next step works once
    await login({ totp: hotp(secret, now + 1) }).expect(200);
    await login({ totp: hotp(secret, now + 1) }).expect(401);

    // backup code: once only
    const backup = enabled.backupCodes[0] as string;
    await login({ totp: backup }).expect(200);
    await login({ totp: backup }).expect(401);

    const events = await prisma.auditEvent.findMany({ where: { action: "auth.mfa_enable" } });
    expect(events).toHaveLength(1);
  }, 60_000);

  it("turning it off needs a valid code", async () => {
    const km = keyMaterial("owner@example.com");
    await post("/setup").send(km).expect(201);
    const res = await post("/auth/login").send({ email: km.email, authKey: km.authKey }).expect(200);
    const cookie = res.headers["set-cookie"] as unknown as string[];
    const send = (p: string) => post(p).set("Cookie", cookie).set("x-csrf-token", res.body.csrfToken);
    await send("/auth/step-up").send({ authKey: km.authKey }).expect(204);
    await send("/auth/mfa/setup").expect(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: km.email } });
    const secret = openSecret(config.AUDIT_HMAC_KEY, user.id, user.totpSecretEnc!);
    await send("/auth/mfa/enable").send({ code: hotp(secret, stepAt()) }).expect(200);

    await send("/auth/mfa/disable").send({ code: "000000" }).expect(401);
    await send("/auth/mfa/disable").send({ code: hotp(secret, stepAt() + 1) }).expect(204);
    await post("/auth/login").send({ email: km.email, authKey: km.authKey }).expect(200);
  }, 60_000);

  it("limits code guesses per account at sign-in, not only per address", async () => {
    const km = keyMaterial("owner@example.com");
    await post("/setup").send(km).expect(201);
    const res = await post("/auth/login").send({ email: km.email, authKey: km.authKey }).expect(200);
    const send = (p: string) => post(p).set("Cookie", res.headers["set-cookie"] as unknown as string[]).set("x-csrf-token", res.body.csrfToken);
    await send("/auth/step-up").send({ authKey: km.authKey }).expect(204);
    await send("/auth/mfa/setup").expect(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: km.email } });
    const secret = openSecret(config.AUDIT_HMAC_KEY, user.id, user.totpSecretEnc!);
    await send("/auth/mfa/enable").send({ code: hotp(secret, stepAt()) }).expect(200); // the account's first code check

    const login = (totp: string) => post("/auth/login").send({ email: km.email, authKey: km.authKey, totp });
    for (let i = 0; i < 9; i++) await login("000000").expect(401);
    // ten checks in five minutes: even the right code waits now
    expect((await login(hotp(secret, stepAt() + 1)).expect(429)).body.error.code).toBe("RATE_LIMITED");
  }, 60_000);
});
