import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, SETUP, createApp, keyMaterial, resetState, rnd } from "./helpers";

interface Session {
  userId: string;
  email: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

const KDF = { alg: "argon2id", m: 65536, t: 3, p: 1 };
const temporary = () => ({ kdfSalt: rnd(16), kdfParams: KDF, authKey: rnd(32), mustChange: true });

/** Roles chosen while adding someone (the way cloud consoles attach permissions to a new user). */
describe("roles when adding people", () => {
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
    write: (method: "post" | "put" | "delete", p: string) => http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const confirm = (s: Session) => as(s).write("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);
  /** Someone already in the organization, optionally with a role. */
  async function member(email: string, roleId?: string): Promise<Session> {
    const authKey = rnd(32);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey) } });
    const m = await prisma.membership.create({ data: { orgId, userId: user.id } });
    if (roleId) await prisma.memberRole.create({ data: { membershipId: m.id, roleId } });
    return login(email, authKey);
  }
  const roleId = async (key: string) => (await prisma.role.findFirstOrThrow({ where: { orgId, key } })).id;
  const rolesOf = async (email: string) =>
    (await prisma.membership.findFirstOrThrow({ where: { user: { email } }, include: { roles: { include: { role: true } } } })).roles.map((r) => r.role.name).sort();
  const accept = (email: string, token: string) => {
    const { orgNameCt: _setupOnly, ...body } = keyMaterial(email);
    return post("/auth/register").send({ ...body, token });
  };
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
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: ["invite", "admin_created"] } });
  });

  it("an owner gives roles while creating someone, after confirming their password; a refusal creates nothing", async () => {
    const auditor = await roleId("auditor");
    const body = { email: "dana@example.com", temporaryPassword: temporary(), roleIds: [auditor] };
    expect(code(await as(owner).write("post", "/users").send(body).expect(403))).toBe("STEP_UP_REQUIRED");
    await confirm(owner);
    expect(code(await as(owner).write("post", "/users").send({ ...body, roleIds: [await roleId("member")] }).expect(400))).toBe("BASELINE_ROLE");
    expect(code(await as(owner).write("post", "/users").send({ ...body, roleIds: [randomUUID()] }).expect(404))).toBe("NOT_FOUND");
    expect(await prisma.user.count({ where: { email: "dana@example.com" } })).toBe(0);

    await as(owner).write("post", "/users").send(body).expect(201);
    const row = (await as(owner).get("/admin/users").expect(200)).body.users.find((u: { email: string }) => u.email === "dana@example.com");
    expect(row.roles).toEqual([{ id: auditor, name: "Auditor" }]);
    expect(await prisma.auditEvent.count({ where: { action: "role.assign", detail: { path: ["via"], equals: "create" } } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { action: "member.create", detail: { path: ["roles"], equals: ["Auditor"] } } })).toBe(1);

    // the activation-link way too
    await as(owner).write("post", "/users").send({ email: "eli@example.com", roleIds: [auditor] }).expect(201);
    expect(await rolesOf("eli@example.com")).toEqual(["Auditor"]);
  });

  it("people who may add users but not give roles add them with the Member role only", async () => {
    const admin = await member("admin@example.com", await roleId("admin"));
    await confirm(admin);
    expect(code(await as(admin).write("post", "/users").send({ email: "x@example.com", temporaryPassword: temporary(), roleIds: [await roleId("auditor")] }).expect(403))).toBe("PERMISSION_DENIED");
    expect(await prisma.user.count({ where: { email: "x@example.com" } })).toBe(0);
    await as(admin).write("post", "/users").send({ email: "x@example.com", temporaryPassword: temporary() }).expect(201);
    expect(await rolesOf("x@example.com")).toEqual([]);
  });

  it("nobody gives a role holding more than they hold themselves", async () => {
    const giver = await prisma.role.create({
      data: { orgId, name: "Role giver", permissions: { create: ["member.read", "member.invite", "role.read", "role.assign"].map((permission) => ({ permission })) } },
    });
    const dee = await member("dee@example.com", giver.id);
    await confirm(dee);
    const refused = await as(dee).write("post", "/users").send({ email: "y@example.com", temporaryPassword: temporary(), roleIds: [await roleId("auditor")] }).expect(403);
    expect(code(refused)).toBe("ESCALATION");
    await as(dee).write("post", "/users").send({ email: "y@example.com", temporaryPassword: temporary(), roleIds: [giver.id] }).expect(201);
    expect(await rolesOf("y@example.com")).toEqual(["Role giver"]);
  });

  it("an invitation gives its roles when accepted, renewed or not, only while whoever chose them still could", async () => {
    const auditor = await roleId("auditor");
    await confirm(owner);
    await as(owner).write("post", "/invitations").send({ email: "fay@example.com", roleIds: [auditor] }).expect(201);
    const listed = (await as(owner).get("/admin/users").expect(200)).body.invitations;
    expect(listed).toEqual([expect.objectContaining({ email: "fay@example.com", roles: [{ id: auditor, name: "Auditor" }] })]);

    // a new link keeps the roles; the old one stops working
    const renewed = (await as(owner).write("post", `/admin/invitations/${listed[0].id}/renew`).expect(200)).body;
    await accept("fay@example.com", renewed.inviteToken).expect(201);
    expect(await rolesOf("fay@example.com")).toEqual(["Auditor"]);
    expect(await prisma.auditEvent.count({ where: { action: "role.assign", actorId: owner.userId, detail: { path: ["via"], equals: "invitation" } } })).toBe(1);

    // someone who loses the right to give roles before the invitation is accepted hands out none
    const giver = await prisma.role.create({
      data: { orgId, name: "Role giver", permissions: { create: ["member.read", "member.invite", "role.read", "role.assign"].map((permission) => ({ permission })) } },
    });
    const dee = await member("dee@example.com", giver.id);
    await confirm(dee);
    const invite = (await as(dee).write("post", "/invitations").send({ email: "gus@example.com", roleIds: [giver.id] }).expect(201)).body;
    await confirm(owner);
    await as(owner).write("put", `/members/${dee.userId}/roles`).send({ roleIds: [] }).expect(200);
    await accept("gus@example.com", invite.inviteToken).expect(201);
    expect(await rolesOf("gus@example.com")).toEqual([]);
  });
});
