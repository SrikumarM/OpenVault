import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { loadConfig } from "../src/common/config";
import { PrismaService } from "../src/common/prisma.service";
import { MailService, type Transport } from "../src/mail/mail.service";
import { ORIGIN, createApp, keyMaterial, resetState, SETUP } from "./helpers";

interface Sent {
  from: string;
  to: string;
  subject: string;
  text: string;
}

describe("optional SMTP email", () => {
  let app: INestApplication;
  let mail: MailService;
  let sent: Sent[];
  let failing = false;
  const transport: Transport = {
    async sendMail(m) {
      if (failing) throw new Error("connection refused");
      sent.push(m);
    },
  };

  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (c: { cookie: string[]; csrf: string }) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", c.cookie),
    send: (p: string) => http().post(`/api/v1${p}`).set("Cookie", c.cookie).set("Origin", ORIGIN).set("x-csrf-token", c.csrf),
  });
  const ok = keyMaterial("owner@example.com");
  async function owner() {
    await post("/setup").send(ok).expect(201);
    const res = await post("/auth/login").send({ email: ok.email, authKey: ok.authKey }).expect(200);
    return { cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken as string };
  }

  beforeAll(async () => {
    app = await createApp();
    mail = app.get(MailService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    sent = [];
    failing = false;
    // reset to "no SMTP" so each test opts in
    (mail as unknown as { transport?: Transport }).transport = undefined;
  });

  it("configuration needs both settings and a smtp(s) URL", () => {
    const base = { NODE_ENV: "test", DATABASE_URL: "postgresql://a:b@localhost/x", REDIS_URL: "redis://localhost", WEB_ORIGIN: "http://localhost:3000", AUDIT_HMAC_KEY: "k".repeat(32) };
    expect(() => loadConfig({ ...base, SMTP_URL: "smtp://u:p@mail.example.com:587" })).toThrow(/SMTP_URL/);
    expect(() => loadConfig({ ...base, SMTP_FROM: "Vault <noreply@example.com>" })).toThrow(/SMTP_URL/);
    expect(() => loadConfig({ ...base, SMTP_URL: "http://mail.example.com", SMTP_FROM: "a@example.com" })).toThrow(/SMTP_URL/);
    expect(loadConfig({ ...base, SMTP_URL: "smtps://u:p@mail.example.com", SMTP_FROM: "Vault <noreply@example.com>" }).SMTP_URL).toBeDefined();
    expect(loadConfig({ ...base, SMTP_URL: "", SMTP_FROM: "" }).SMTP_URL).toBeUndefined(); // compose passes unset values as ""
  });

  it("without SMTP the administrator still gets the invitation token, and nothing is sent", async () => {
    expect(mail.enabled).toBe(false);
    const s = await owner();
    const r = (await as(s).send("/invitations").send({ email: "new@example.com" }).expect(201)).body;
    expect(r).toMatchObject({ emailed: false, inviteToken: expect.any(String) });
    expect(await mail.deliverNotifications()).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("with SMTP the invitation is emailed and the token is not shown to the administrator", async () => {
    const s = await owner();
    mail.useTransport(transport, "Vault <noreply@example.com>");
    const r = (await as(s).send("/invitations").send({ email: "new@example.com" }).expect(201)).body;
    expect(r.emailed).toBe(true);
    expect(r.inviteToken).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "new@example.com", from: "Vault <noreply@example.com>" });
    const token = sent[0]!.text.match(/\/register\?token=([\w-]+)/)?.[1];
    expect(token).toBeTruthy();

    // the emailed link really works
    const { orgNameCt: _o, ...mk } = keyMaterial("new@example.com");
    await post("/auth/register").send({ ...mk, token }).expect(201);
  });

  it("falls back to showing the token if the SMTP server is down", async () => {
    const s = await owner();
    await app.get(PrismaService).instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: ["invite", "admin_created"] } });
    mail.useTransport(transport, "noreply@example.com");
    failing = true;
    const r = (await as(s).send("/users").send({ email: "u@example.com" }).expect(201)).body;
    expect(r).toMatchObject({ emailed: false, activationToken: expect.any(String) });
  });

  it("emails notifications once, in generic words, and retries after a failure", async () => {
    const s = await owner();
    const key = Buffer.alloc(65, 7).toString("base64url");
    await as(s).send("/auth/step-up").send({ authKey: ok.authKey }).expect(204);
    mail.useTransport(transport, "noreply@example.com");

    failing = true;
    await as(s).send("/escrow/enable").send({ publicKey: key, fingerprint: Buffer.alloc(32, 1).toString("base64url") }).expect(204);
    expect(await mail.deliverNotifications()).toBe(0); // server down: nothing lost
    expect(sent).toHaveLength(0);

    failing = false;
    expect(await mail.deliverNotifications()).toBe(1);
    expect(sent[0]).toMatchObject({ to: "owner@example.com", subject: "Recovery escrow was turned on for your organization" });
    expect(sent[0]!.text).toContain("/vault");
    expect(sent[0]!.text).not.toMatch(/token|password:|fingerprint/i);
    expect(await mail.deliverNotifications()).toBe(0); // already sent
    expect(sent).toHaveLength(1);
  });
});
