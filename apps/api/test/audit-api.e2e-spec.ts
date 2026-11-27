import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, SETUP } from "./helpers";

describe("audit viewer API", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);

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

  async function session(email: string, authKey: string) {
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken as string };
  }

  it("lets the owner list, filter, verify and export; members without the permission get 403", async () => {
    const owner = keyMaterial("owner@example.com");
    await post("/setup").send(owner).expect(201);
    const o = await session(owner.email, owner.authKey);

    // a regular member, registered through an invitation
    const invite = (await post("/invitations").set("Cookie", o.cookie).set("x-csrf-token", o.csrf).send({ email: "m@example.com" }).expect(201)).body.inviteToken;
    const { orgNameCt: _x, ...mat } = keyMaterial("m@example.com");
    await post("/auth/register").send({ ...mat, token: invite }).expect(201);
    const m = await session("m@example.com", mat.authKey);

    await request(app.getHttpServer()).get("/api/v1/audit").set("Cookie", m.cookie).expect(403);
    await request(app.getHttpServer()).get("/api/v1/audit").expect(401);

    const list = (await request(app.getHttpServer()).get("/api/v1/audit?limit=2").set("Cookie", o.cookie).expect(200)).body;
    expect(list.events).toHaveLength(2);
    expect(list.hasMore).toBe(true);
    expect(Number(list.events[0].seq)).toBeGreaterThan(Number(list.events[1].seq)); // newest first
    const older = (await request(app.getHttpServer()).get(`/api/v1/audit?before=${list.events[1].seq}`).set("Cookie", o.cookie).expect(200)).body;
    expect(older.events.every((e: { seq: string }) => Number(e.seq) < Number(list.events[1].seq))).toBe(true);
    const failures = (await request(app.getHttpServer()).get("/api/v1/audit?outcome=failure").set("Cookie", o.cookie).expect(200)).body;
    expect(failures.events.every((e: { outcome: string }) => e.outcome === "failure")).toBe(true);

    expect((await request(app.getHttpServer()).get("/api/v1/audit/verify").set("Cookie", o.cookie).expect(200)).body).toEqual({ intact: true, brokenAt: null });

    // CSV export neutralises formula cells
    await prisma.auditEvent.updateMany({ where: { action: "auth.login" }, data: { resource: "=HYPERLINK(1)" } }); // tampering, so the chain breaks too
    const csv = (await request(app.getHttpServer()).get("/api/v1/audit/export").set("Cookie", o.cookie).expect(200)).text;
    expect(csv).toContain(`"'=HYPERLINK(1)"`);
    expect(csv.split("\r\n")[0]).toBe("seq,at,actor,action,resource,resourceLabel,outcome,ip,detail");
    const verify = (await request(app.getHttpServer()).get("/api/v1/audit/verify").set("Cookie", o.cookie).expect(200)).body;
    expect(verify.intact).toBe(false);
    expect(verify.brokenAt).toBeTruthy();
  }, 60_000);
});
