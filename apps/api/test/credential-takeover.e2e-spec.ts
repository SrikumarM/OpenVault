import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { FirstSignInService } from "../src/auth/first-sign-in";
import { PrismaService } from "../src/common/prisma.service";
import { MailService, type Transport } from "../src/mail/mail.service";
import { ORIGIN, SETUP, createApp, keyMaterial, resetState, rnd } from "./helpers";

interface Session {
  userId: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

const KDF = { alg: "argon2id", m: 65536, t: 3, p: 1 };
const temporary = () => ({ kdfSalt: rnd(16), kdfParams: KDF, authKey: rnd(32), mustChange: false });
const material = (email: string) => {
  const { email: _e, orgNameCt: _o, ...rest } = keyMaterial(email);
  return rest;
};

/**
 * Sign-in details an administrator saw (a temporary password, a link shown instead of emailed) open only an account whose
 * access that administrator could give. Otherwise anyone who may add people takes over access someone else gave.
 */
describe("sign-in details open no more than their issuer could give", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let mail: MailService;
  let orgId: string;
  let sent: { text: string }[];
  const transport: Transport = {
    async sendMail(m) {
      sent.push(m);
    },
  };
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    write: (method: "post" | "put", p: string) => http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code;
  const confirm = (s: Session) => as(s).write("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);
  async function login(email: string, authKey: string): Promise<Session> {
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { userId: res.body.user.id, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, authKey };
  }
  const roleId = async (key: string) => (await prisma.role.findFirstOrThrow({ where: { orgId, key } })).id;
  const rolesOf = async (email: string) =>
    (await prisma.membership.findFirstOrThrow({ where: { user: { email } }, include: { roles: { include: { role: true } } } })).roles.map((r) => r.role.name).sort();
  /** First sign-in with a temporary password: the ticket, then the person's own keys. */
  async function firstSignIn(email: string, authKey: string, expected: number) {
    const step = await post("/auth/login").send({ email, authKey }).expect(403);
    if (code(step) === "CREDENTIAL_NOT_TRUSTED") {
      // Login refuses early; /auth/first-sign-in must refuse on its own too, so it is checked with a ticket issued directly.
      expect(expected).toBe(403);
      const { id } = await prisma.user.findUniqueOrThrow({ where: { email } });
      const ticket = await app.get(FirstSignInService).issue(id);
      return post("/auth/first-sign-in").send({ ticket, ...material(email) }).expect(403);
    }
    expect(code(step)).toBe("PASSWORD_SETUP_REQUIRED");
    return post("/auth/first-sign-in").send({ ticket: step.body.error.details.ticket, ...material(email) }).expect(expected);
  }
  const register = (email: string, token: string) => post("/auth/register").send({ ...material(email), email, token });
  const emailedToken = (): string => {
    const token = sent.map((m) => m.text.match(/\/register\?token=([\w-]+)/)?.[1]).find(Boolean);
    expect(token).toBeTruthy();
    return token!;
  };
  const status = async (email: string) => (await prisma.user.findUniqueOrThrow({ where: { email } })).status;

  let owner: Session;
  let admin: Session;
  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
    mail = app.get(MailService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    sent = [];
    // no SMTP unless a test opts in
    (mail as unknown as { transport?: Transport }).transport = undefined;
    const km = keyMaterial("owner@example.com");
    await post("/setup").send(km).expect(201);
    owner = await login(km.email, km.authKey);
    orgId = (await prisma.organization.findFirstOrThrow()).id;
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: ["invite", "admin_created"] } });
    // the built-in Admin role adds people but cannot give roles
    const authKey = rnd(32);
    const user = await prisma.user.create({ data: { email: "admin@example.com", status: "ACTIVE", authHash: await hash(authKey) } });
    const m = await prisma.membership.create({ data: { orgId, userId: user.id } });
    await prisma.memberRole.create({ data: { membershipId: m.id, roleId: await roleId("admin") } });
    admin = await login("admin@example.com", authKey);
  });

  it("someone who cannot give an account's roles cannot set its sign-in details; an owner can", async () => {
    await confirm(owner);
    const { userId } = (await as(owner).write("post", "/users").send({ email: "dana@example.com", temporaryPassword: temporary(), roleIds: [await roleId("auditor")] }).expect(201)).body;
    expect(code(await as(admin).write("post", `/admin/users/${userId}/temporary-password`).send(temporary()).expect(403))).toBe("ESCALATION");
    expect(code(await as(admin).write("post", `/admin/users/${userId}/activation`).expect(403))).toBe("ESCALATION");
    expect(await prisma.auditEvent.count({ where: { action: { in: ["member.temporary_password", "member.activation_renew"] } } })).toBe(0);

    const temp = temporary();
    await as(owner).write("post", `/admin/users/${userId}/temporary-password`).send(temp).expect(200);
    await firstSignIn("dana@example.com", temp.authKey, 200);
    expect(await rolesOf("dana@example.com")).toEqual(["Auditor"]);
  });

  it("a temporary password stops working once the account is given roles its issuer cannot give", async () => {
    const temp = temporary();
    const { userId } = (await as(admin).write("post", "/users").send({ email: "eve@example.com", temporaryPassword: temp }).expect(201)).body;
    await confirm(owner);
    await as(owner).write("put", `/members/${userId}/roles`).send({ roleIds: [await roleId("auditor")] }).expect(200);
    expect(code(await firstSignIn("eve@example.com", temp.authKey, 403))).toBe("CREDENTIAL_NOT_TRUSTED");
    expect(await status("eve@example.com")).toBe("PENDING_ACTIVATION");
    expect(await prisma.temporaryPassword.count({ where: { userId } })).toBe(1);

    // a custom role (no key) counts too, even one holding only what the issuer holds: giving roles is the issuer's limit
    const custom = await prisma.role.create({ data: { orgId, name: "Readers", permissions: { create: [{ permission: "member.read" }] } } });
    const temp2 = temporary();
    const other = (await as(admin).write("post", "/users").send({ email: "eva@example.com", temporaryPassword: temp2 }).expect(201)).body;
    await as(owner).write("put", `/members/${other.userId}/roles`).send({ roleIds: [custom.id] }).expect(200);
    expect(code(await as(admin).write("post", `/admin/users/${other.userId}/temporary-password`).send(temporary()).expect(403))).toBe("ESCALATION");
    expect(code(await firstSignIn("eva@example.com", temp2.authKey, 403))).toBe("CREDENTIAL_NOT_TRUSTED");
  });

  it("a scheduled rule counts before it starts, for temporary passwords and shown links alike", async () => {
    const temp = temporary();
    const a = (await as(admin).write("post", "/users").send({ email: "fay@example.com", temporaryPassword: temp }).expect(201)).body;
    const b = (await as(admin).write("post", "/users").send({ email: "gus@example.com" }).expect(201)).body;
    expect(b).toMatchObject({ emailed: false, activationToken: expect.any(String) });
    await confirm(owner);
    const validFrom = new Date(Date.now() + 24 * 3_600_000).toISOString();
    for (const userId of [a.userId, b.userId]) {
      await as(owner).write("post", "/grants").send({ userId, permission: "role.assign", effect: "ALLOW", scopeType: "organization", validFrom }).expect(201);
    }
    expect(code(await firstSignIn("fay@example.com", temp.authKey, 403))).toBe("CREDENTIAL_NOT_TRUSTED");
    expect(code(await register("gus@example.com", b.activationToken).expect(403))).toBe("CREDENTIAL_NOT_TRUSTED");
    // refused, not spent: the link still works once the access is sorted out
    expect(await status("gus@example.com")).toBe("PENDING_ACTIVATION");
    expect(await prisma.invitation.count({ where: { kind: "ACCOUNT_ACTIVATION", email: "gus@example.com", usedAt: null } })).toBe(1);
    await prisma.grant.deleteMany({ where: { userId: b.userId } });
    await register("gus@example.com", b.activationToken).expect(201);
  });

  it("an emailed activation link is not held to who created the account: they never saw it", async () => {
    mail.useTransport(transport, "noreply@example.com");
    const made = (await as(admin).write("post", "/users").send({ email: "hal@example.com" }).expect(201)).body;
    expect(made.emailed).toBe(true);
    await confirm(owner);
    await as(owner).write("put", `/members/${made.userId}/roles`).send({ roleIds: [await roleId("auditor")] }).expect(200);
    await register("hal@example.com", emailedToken()).expect(201);
    expect(await rolesOf("hal@example.com")).toEqual(["Auditor"]);
  });

  it("an invitation renewed by someone who cannot give its roles gives them only when emailed", async () => {
    const auditor = await roleId("auditor");
    await confirm(owner);
    await as(owner).write("post", "/invitations").send({ email: "ivy@example.com", roleIds: [auditor] }).expect(201);
    await as(owner).write("post", "/invitations").send({ email: "jon@example.com", roleIds: [auditor] }).expect(201);
    const listed: { id: string; email: string }[] = (await as(owner).get("/admin/users").expect(200)).body.invitations;
    const id = (email: string) => listed.find((i) => i.email === email)!.id;

    // shown to the renewer: the person joins, without the role
    const shown = (await as(admin).write("post", `/admin/invitations/${id("ivy@example.com")}/renew`).expect(200)).body;
    await register("ivy@example.com", shown.inviteToken).expect(201);
    expect(await rolesOf("ivy@example.com")).toEqual([]);

    // emailed: the renewer never saw it, so the owner's choice stands
    mail.useTransport(transport, "noreply@example.com");
    expect((await as(admin).write("post", `/admin/invitations/${id("jon@example.com")}/renew`).expect(200)).body.emailed).toBe(true);
    await register("jon@example.com", emailedToken()).expect(201);
    expect(await rolesOf("jon@example.com")).toEqual(["Auditor"]);
  });

  it("an account with only the Member role works as before, whoever set it up", async () => {
    await confirm(owner);
    const { userId } = (await as(owner).write("post", "/users").send({ email: "kim@example.com", temporaryPassword: temporary() }).expect(201)).body;
    const temp = temporary();
    await as(admin).write("post", `/admin/users/${userId}/temporary-password`).send(temp).expect(200);
    await firstSignIn("kim@example.com", temp.authKey, 200);

    const made = (await as(owner).write("post", "/users").send({ email: "lee@example.com" }).expect(201)).body;
    const renewed = (await as(admin).write("post", `/admin/users/${made.userId}/activation`).expect(200)).body;
    await register("lee@example.com", renewed.activationToken).expect(201);
    expect(await status("lee@example.com")).toBe("ACTIVE");
  });
});
