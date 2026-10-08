import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { ORIGIN, createApp, keyMaterial, resetState } from "./helpers";

interface S {
  cookie: string[];
  csrf: string;
  id: string;
  authKey: string;
}

describe("authorization administration", () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN);
  const as = (s: S) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    send: (m: "post" | "delete", p: string) => http()[m](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  async function login(email: string, authKey: string): Promise<S> {
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, id: res.body.user.id, authKey };
  }
  const stepUp = (s: S) => as(s).send("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);

  async function world() {
    const ok = keyMaterial("owner@example.com");
    await post("/setup").send(ok).expect(201);
    const owner = await login(ok.email, ok.authKey);
    const invite = (await as(owner).send("post", "/invitations").send({ email: "m@example.com" }).expect(201)).body.inviteToken;
    const { orgNameCt: _o, ...mk } = keyMaterial("m@example.com");
    await post("/auth/register").send({ ...mk, token: invite }).expect(201);
    const member = await login(mk.email, mk.authKey);
    return { owner, member };
  }

  beforeAll(async () => {
    app = await createApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  it("grants and revokes an organization permission, with step-up and audit", async () => {
    const { owner, member } = await world();
    await as(member).get("/audit").expect(403);

    const body = { userId: member.id, permission: "audit.read", effect: "ALLOW", scopeType: "organization" };
    expect((await as(owner).send("post", "/authz/grants").send(body).expect(403)).body.error.code).toBe("STEP_UP_REQUIRED");
    await stepUp(owner);
    const id = (await as(owner).send("post", "/authz/grants").send(body).expect(201)).body.id;
    await as(member).get("/audit").expect(200);

    const list = (await as(owner).get(`/authz/grants?userId=${member.id}`).expect(200)).body.grants;
    expect(list).toEqual([expect.objectContaining({ id, permission: "audit.read", effect: "ALLOW" })]);

    await as(owner).send("delete", `/authz/grants/${id}`).expect(204);
    await as(member).get("/audit").expect(403);
  }, 60_000);

  it("an explicit deny beats an allow, and the simulator shows why", async () => {
    const { owner, member } = await world();
    await stepUp(owner);
    const base = { userId: member.id, permission: "audit.read", scopeType: "organization" };
    await as(owner).send("post", "/authz/grants").send({ ...base, effect: "ALLOW" }).expect(201);
    const sim1 = (await as(owner).send("post", "/authz/simulate").send({ userId: member.id, permission: "audit.read" }).expect(200)).body;
    expect(sim1.decision).toBe("ALLOWED");

    await as(owner).send("post", "/authz/grants").send({ ...base, effect: "DENY" }).expect(201);
    const sim2 = (await as(owner).send("post", "/authz/simulate").send({ userId: member.id, permission: "audit.read" }).expect(200)).body;
    expect(sim2.decision).toBe("DENIED");
    expect(JSON.stringify(sim2.trace)).toMatch(/DENY|deny/);
    await as(member).get("/audit").expect(403);
  }, 60_000);

  it("refuses vault-content grants, unknown permissions, strangers, and escalation", async () => {
    const { owner, member } = await world();
    await stepUp(owner);
    const b = { userId: member.id, effect: "ALLOW", scopeType: "organization" };
    expect((await as(owner).send("post", "/authz/grants").send({ ...b, permission: "item.read" }).expect(400)).body.error.code).toBe("USE_SHARING");
    await as(owner).send("post", "/authz/grants").send({ ...b, permission: "not.a_permission" }).expect(400);
    await as(owner).send("post", "/authz/grants").send({ ...b, userId: "00000000-0000-4000-8000-000000000000", permission: "audit.read" }).expect(404);

    // a delegate with permission.assign cannot hand out what they do not hold themselves
    await as(owner).send("post", "/authz/grants").send({ ...b, permission: "permission.assign" }).expect(201);
    await stepUp(member);
    const res = await as(member).send("post", "/authz/grants").send({ userId: member.id, effect: "ALLOW", scopeType: "organization", permission: "logs.manage_retention" });
    expect(res.status).toBe(403);
  }, 60_000);

  it("an ordinary member cannot read or change grants", async () => {
    const { member } = await world();
    await as(member).get("/authz/grants").expect(403);
    await as(member).send("post", "/authz/simulate").send({ userId: member.id, permission: "audit.read" }).expect(403);
    expect((await as(member).get("/authz/permissions").expect(200)).body.permissions.length).toBeGreaterThan(50);
  }, 60_000);
});
