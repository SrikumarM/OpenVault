import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { hotp, openSecret, stepAt } from "../src/auth/totp";
import { APP_CONFIG, type AppConfig } from "../src/common/config";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, SETUP } from "./helpers";

/** With two-step verification required, someone without it sets up an authenticator app right after their password. */
describe("two-step verification required: set up at sign-in", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let config: AppConfig;
  const before = process.env.MFA_REQUIRED;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);

  beforeAll(async () => {
    process.env.MFA_REQUIRED = "true";
    app = await createApp();
    prisma = app.get(PrismaService);
    config = app.get<AppConfig>(APP_CONFIG);
  });
  afterAll(async () => {
    process.env.MFA_REQUIRED = before;
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  async function owner() {
    const acct = keyMaterial("owner@example.com");
    await post("/setup").send(acct).expect(201);
    return acct;
  }
  const secretOf = async (email: string) => {
    const u = await prisma.user.findUniqueOrThrow({ where: { email } });
    return openSecret(config.AUDIT_HMAC_KEY, u.id, u.totpSecretEnc!);
  };

  it("the policy is on, and the sign-in screen can tell", async () => {
    expect(config.MFA_REQUIRED).toBe(true);
    expect((await http().get("/api/v1/auth/registration").expect(200)).body).toMatchObject({ mfaRequired: true });
  });

  it("a right password without a second factor starts set-up, not a session", async () => {
    const acct = await owner();
    const first = await post("/auth/login").send({ email: acct.email, authKey: acct.authKey }).expect(403);
    expect(first.body.error.code).toBe("MFA_ENROLLMENT_REQUIRED");
    expect(first.headers["set-cookie"]).toBeUndefined();
    const d = first.body.error.details as { ticket: string; secret: string; otpauthUri: string };
    expect(d.otpauthUri).toMatch(/^otpauth:\/\/totp\/Open%20Vault%3Aowner%40example\.com\?secret=[A-Z2-7]+&issuer=Open%20Vault/);
    // signing in again shows the same secret (already scanned QR codes keep working), with a new ticket
    const again = (await post("/auth/login").send({ email: acct.email, authKey: acct.authKey }).expect(403)).body.error.details;
    expect(again.secret).toBe(d.secret);
    expect(again.ticket).not.toBe(d.ticket);
    // a wrong password gets nothing
    expect((await post("/auth/login").send({ email: acct.email, authKey: keyMaterial("x@example.com").authKey }).expect(401)).body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("the first code turns it on, starts the session and returns backup codes; the ticket works once", async () => {
    const acct = await owner();
    const { ticket } = (await post("/auth/login").send({ email: acct.email, authKey: acct.authKey }).expect(403)).body.error.details;
    const secret = await secretOf(acct.email);

    expect((await post("/auth/mfa/enroll").send({ ticket, code: hotp(secret, stepAt() - 40) }).expect(401)).body.error.code).toBe("INVALID_CODE");
    // a mistyped code does not use up the ticket
    const ok = await post("/auth/mfa/enroll").send({ ticket, code: hotp(secret, stepAt()) }).expect(200);
    expect(ok.body.csrfToken).toBeTruthy();
    expect(ok.body.keys.wrappedAccountKey).toBeTruthy();
    expect(ok.body.backupCodes).toHaveLength(10);
    expect(ok.headers["set-cookie"]).toBeDefined();
    const user = await prisma.user.findUniqueOrThrow({ where: { email: acct.email } });
    expect(user.totpEnabledAt).not.toBeNull();
    expect(await prisma.auditEvent.count({ where: { action: "auth.mfa_enable", outcome: "success" } })).toBe(1);

    expect((await post("/auth/mfa/enroll").send({ ticket, code: hotp(secret, stepAt()) }).expect(401)).body.error.code).toBe("ENROLLMENT_EXPIRED");
    // from now on the code is asked for at every sign-in
    expect((await post("/auth/login").send({ email: acct.email, authKey: acct.authKey }).expect(401)).body.error.code).toBe("MFA_REQUIRED");
    await post("/auth/login").send({ email: acct.email, authKey: acct.authKey, totp: ok.body.backupCodes[0] }).expect(200);
  });

  it("the authenticator app cannot be turned off while it is the only second factor", async () => {
    const acct = await owner();
    const { ticket } = (await post("/auth/login").send({ email: acct.email, authKey: acct.authKey }).expect(403)).body.error.details;
    const ok = await post("/auth/mfa/enroll").send({ ticket, code: hotp(await secretOf(acct.email), stepAt()) }).expect(200);
    const cookie = ok.headers["set-cookie"] as unknown as string[];
    const csrf = ok.body.csrfToken as string;
    await post("/auth/step-up").set("Cookie", cookie).set("x-csrf-token", csrf).send({ authKey: acct.authKey }).expect(204);
    const off = await post("/auth/mfa/disable").set("Cookie", cookie).set("x-csrf-token", csrf).send({ code: ok.body.backupCodes[1] }).expect(409);
    expect(off.body.error.code).toBe("MFA_REQUIRED_BY_POLICY");
  });

  it("a forged or expired ticket gets nothing", async () => {
    expect((await post("/auth/mfa/enroll").send({ ticket: "A".repeat(43), code: "123456" }).expect(401)).body.error.code).toBe("ENROLLMENT_EXPIRED");
  });
});
