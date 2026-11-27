import "reflect-metadata";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { AuditForwarder } from "../src/audit/audit-forwarder";
import { AuditService } from "../src/audit/audit.service";
import { APP_CONFIG, type AppConfig } from "../src/common/config";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, SETUP } from "./helpers";

interface S {
  cookie: string[];
  csrf: string;
  id: string;
  authKey: string;
}

describe("audit retention and forwarding", () => {
  let app: INestApplication;
  let collector: Server;
  let received: { signature: string; body: string }[] = [];
  let collectorStatus = 200;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (s: S) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    send: (m: "post" | "delete", p: string) => http()[m](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  async function world() {
    const ok = keyMaterial("owner@example.com");
    await post("/setup").send(ok).expect(201);
    const res = await post("/auth/login").send({ email: ok.email, authKey: ok.authKey }).expect(200);
    const owner: S = { cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, id: res.body.user.id, authKey: ok.authKey };
    const invite = (await as(owner).send("post", "/invitations").send({ email: "m@example.com" }).expect(201)).body.inviteToken;
    const { orgNameCt: _o, ...mk } = keyMaterial("m@example.com");
    await post("/auth/register").send({ ...mk, token: invite }).expect(201);
    const r2 = await post("/auth/login").send({ email: mk.email, authKey: mk.authKey }).expect(200);
    const member: S = { cookie: r2.headers["set-cookie"] as unknown as string[], csrf: r2.body.csrfToken, id: r2.body.user.id, authKey: mk.authKey };
    return { owner, member };
  }
  const stepUp = (s: S) => as(s).send("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);

  beforeAll(async () => {
    app = await createApp();
    collector = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({ signature: String(req.headers["x-pm-signature"]), body: Buffer.concat(chunks).toString() });
        res.statusCode = collectorStatus;
        res.end();
      });
    });
    await new Promise<void>((r) => collector.listen(0, "127.0.0.1", r));
  });
  afterAll(async () => {
    collector.close();
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    received = [];
    collectorStatus = 200;
    const cfg = app.get<AppConfig>(APP_CONFIG);
    cfg.AUDIT_FORWARD_URL = undefined;
    cfg.AUDIT_FORWARD_SECRET = undefined;
  });

  it("purging old events keeps the chain verifiable and always keeps the newest event", async () => {
    const { owner } = await world();
    const audit = app.get(AuditService);
    const prisma = app.get(PrismaService);
    const before = await prisma.auditEvent.count();
    expect(before).toBeGreaterThan(2);
    expect(await audit.verify()).toBeNull();

    const removed = await audit.purgeOlderThan(-1); // a cutoff in the future: everything is "old"
    expect(removed).toBe(before - 1);
    expect(await prisma.auditEvent.count()).toBe(1);
    expect(await audit.verify()).toBeNull(); // the anchor bridges the gap

    // new events still chain onto the survivor
    await stepUp(owner);
    expect(await audit.verify()).toBeNull();

    // tampering after a purge is still detected
    await prisma.$executeRawUnsafe(`UPDATE "AuditEvent" SET "action" = 'forged' WHERE seq = (SELECT max(seq) FROM "AuditEvent")`);
    expect(await audit.verify()).not.toBeNull();
  }, 120_000);

  it("the retention endpoints need the permission and step-up, enforce the minimum, and are audited", async () => {
    const { owner, member } = await world();
    await as(member).get("/audit/retention").expect(403);
    await as(member).send("post", "/audit/purge").expect(403);

    expect((await as(owner).get("/audit/retention").expect(403)).body.error.code).toBe("STEP_UP_REQUIRED"); // critical permission
    expect((await as(owner).send("post", "/audit/retention").send({ days: 90 }).expect(403)).body.error.code).toBe("STEP_UP_REQUIRED");
    await stepUp(owner);
    expect((await as(owner).get("/audit/retention").expect(200)).body).toEqual({ days: null, anchorSeq: "0", forwarding: { enabled: false, forwardedSeq: "0" } });
    await as(owner).send("post", "/audit/retention").send({ days: 5 }).expect(400); // minimum is 30
    await as(owner).send("post", "/audit/retention").send({ days: 90 }).expect(204);
    expect((await as(owner).get("/audit/retention").expect(200)).body.days).toBe(90);
    expect((await as(owner).send("post", "/audit/purge").expect(200)).body).toEqual({ removed: 0 }); // nothing is that old
    const events = (await as(owner).get("/audit?action=audit.").expect(200)).body.events.map((e: { action: string }) => e.action);
    expect(events).toEqual(expect.arrayContaining(["audit.retention_update", "audit.purge"]));
    expect((await as(owner).get("/audit/verify").expect(200)).body.intact).toBe(true);
    await as(owner).send("post", "/audit/retention").send({ days: null }).expect(204);
  }, 120_000);

  it("forwards signed batches in order, resumes after a failure, and never purges what was not delivered", async () => {
    const { owner } = await world();
    const cfg = app.get<AppConfig>(APP_CONFIG);
    const forwarder = app.get(AuditForwarder);
    const prisma = app.get(PrismaService);
    expect(await forwarder.forwardPending()).toBe(0); // not configured

    cfg.AUDIT_FORWARD_URL = `http://127.0.0.1:${(collector.address() as AddressInfo).port}/ingest`;
    cfg.AUDIT_FORWARD_SECRET = "forwarding-secret-0123456789";
    collectorStatus = 500;
    await expect(forwarder.forwardPending()).rejects.toThrow(/500/);
    expect((await prisma.instanceSettings.findUnique({ where: { id: 1 } }))?.auditForwardedSeq).toBe(0n); // nothing marked as delivered

    collectorStatus = 200;
    const total = await prisma.auditEvent.count();
    expect(await forwarder.forwardPending()).toBe(total);
    const batch = received[received.length - 1]!;
    expect(batch.signature).toBe(`sha256=${createHmac("sha256", cfg.AUDIT_FORWARD_SECRET).update(batch.body).digest("hex")}`);
    const events = JSON.parse(batch.body).events as { seq: string; hash: string; prevHash: string }[];
    expect(events.map((e) => Number(e.seq))).toEqual([...events.map((e) => Number(e.seq))].sort((a, b) => a - b));
    expect(events[1]!.prevHash).toBe(events[0]!.hash);
    expect(JSON.stringify(events)).not.toMatch(/authKey|password/i);
    expect(await forwarder.forwardPending()).toBe(0); // caught up

    // retention with forwarding on: only delivered events can be removed
    await stepUp(owner); // new, undelivered event
    await as(owner).send("post", "/audit/retention").send({ days: 30 }).expect(204);
    const audit = app.get(AuditService);
    const forwarded = (await prisma.instanceSettings.findUnique({ where: { id: 1 } }))!.auditForwardedSeq;
    const deliverable = await prisma.auditEvent.count({ where: { seq: { lte: forwarded } } });
    const undelivered = await prisma.auditEvent.count({ where: { seq: { gt: forwarded } } });
    expect(undelivered).toBeGreaterThan(0);
    expect(await audit.purgeOlderThan(-1, forwarded)).toBe(deliverable);
    expect(await prisma.auditEvent.count({ where: { seq: { gt: forwarded } } })).toBe(undelivered);
    expect(await audit.verify()).toBeNull();
  }, 120_000);
});
