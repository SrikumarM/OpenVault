import "reflect-metadata";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { generateIdentity } from "../src/backups/age";
import { BackupScheduler, RESTORE_LOCK } from "../src/backups/backup-scheduler";
import { BackupService } from "../src/backups/backup.service";
import type { OAuthSecrets } from "../src/backups/oauth";
import { PrismaService } from "../src/common/prisma.service";
import { RedisService } from "../src/common/redis.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  userId: string;
  email: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

// The same throwaway S3-compatible store as test/backups.e2e-spec.ts.
const S3_ENDPOINT = process.env.TEST_S3_ENDPOINT ?? "http://127.0.0.1:18334";
const BUCKET = "pm-backup-test";
const s3 = new S3Client({ region: "us-east-1", endpoint: S3_ENDPOINT, forcePathStyle: true, credentials: { accessKeyId: "test", secretAccessKey: "test-secret-value" } });
const UNREACHABLE = "http://127.0.0.1:1";
const s3Config = (endpoint = S3_ENDPOINT, bucket = BUCKET) => ({ endpoint, region: "us-east-1", bucket, prefix: "pm/flows", forcePathStyle: true });
const destinationBody = () => ({ name: `Store ${randomUUID().slice(0, 8)}`, kind: "S3", config: s3Config(), secrets: { accessKeyId: "test", secretAccessKey: "s3-secret" } });
const CLIENT = { clientId: "cid", clientSecret: "client-secret" };
const invalidGrant = () => Response.json({ error: "invalid_grant", error_description: "revoked" }, { status: 400 });

/**
 * State-by-state flows of database backups (ADR-019) that test/backups.e2e-spec.ts does not walk: who may do what,
 * destinations in each status, retired keys, paused jobs and policies, runs that are gone, offline backups of others,
 * and the setup-page restore once setup is done.
 */
describe("backup flows", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let service: BackupService;
  let orgId: string;
  let owner: Session;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const redis = () => app.get(RedisService).client;

  async function login(email: string, authKey: string): Promise<Session> {
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { userId: res.body.user.id, email, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, authKey };
  }
  const as = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    write: (method: "post" | "put" | "patch" | "delete", p: string) => http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const confirm = (s: Session) => as(s).write("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);
  const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code;
  async function member(email: string, roleKey?: string, permissions?: string[]): Promise<Session> {
    const authKey = rnd(32);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey) } });
    const m = await prisma.membership.create({ data: { orgId, userId: user.id } });
    const role = roleKey
      ? await prisma.role.findFirstOrThrow({ where: { orgId, key: roleKey } })
      : permissions
        ? await prisma.role.create({ data: { orgId, name: `Custom ${email}`, permissions: { create: permissions.map((permission) => ({ permission })) } } })
        : null;
    if (role) await prisma.memberRole.create({ data: { membershipId: m.id, roleId: role.id } });
    return login(email, authKey);
  }
  async function destination(): Promise<string> {
    await confirm(owner);
    return (await as(owner).write("post", "/backups/destinations").send(destinationBody()).expect(201)).body.id;
  }
  /** A drive destination, signed in (READY with `refreshToken`) or not (NEEDS_AUTH). */
  async function drive(kind: "GDRIVE" | "ONEDRIVE", refreshToken?: string): Promise<string> {
    await confirm(owner);
    const config = kind === "GDRIVE" ? { folderName: "Keepass backups" } : { tenant: "common" };
    const id = (await as(owner).write("post", "/backups/destinations").send({ name: `${kind} ${randomUUID().slice(0, 8)}`, kind, config, secrets: CLIENT }).expect(201)).body.id;
    if (refreshToken) await prisma.backupDestination.update({ where: { id }, data: { status: "READY", secretsCt: service.sealSecrets(id, { ...CLIENT, refreshToken }) } });
    return id;
  }
  async function job(destinationId: string, extra: Record<string, unknown> = {}) {
    return (await as(owner).write("post", "/backups/jobs").send({ name: `Job ${randomUUID().slice(0, 8)}`, cron: "0 2 * * *", timeZone: "UTC", destinationId, fileName: `pm-${randomUUID().slice(0, 8)}`, ...extra }).expect(201)).body;
  }
  const key = async () => (await as(owner).write("post", "/backups/keys").send({ name: `Key ${randomUUID().slice(0, 8)}`, recipient: generateIdentity().recipient }).expect(201)).body;
  const successRun = (jobId: string | null, destinationId: string, day: number, remoteId = `pm/flows/day${day}.dump`) =>
    prisma.backupRun.create({ data: { jobId, destinationId, trigger: "SCHEDULE", status: "SUCCESS", startedAt: new Date(Date.UTC(2026, 9, day, 2)), finishedAt: new Date(), fileName: `day${day}.dump`, remoteId } });
  const status = async (id: string) => (await prisma.backupDestination.findUniqueOrThrow({ where: { id } })).status;
  const storedSecrets = async (id: string) => service.openSecrets<OAuthSecrets>(await prisma.backupDestination.findUniqueOrThrow({ where: { id } }));
  const binary: Parameters<request.Test["parse"]>[0] = (res, done) => {
    const parts: Buffer[] = [];
    res.on("data", (d: Buffer) => parts.push(d));
    res.on("end", () => done(null, Buffer.concat(parts)));
  };

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
    service = app.get(BackupService);
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET })).catch(() => undefined);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    await service.ensureKeyCheck();
    const km = keyMaterial("owner@example.com");
    await post("/setup").send(km).expect(201);
    owner = await login(km.email, km.authKey);
    orgId = (await prisma.organization.findFirstOrThrow()).id;
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("an auditor sees every backup list but changes, runs and takes away nothing; a member sees nothing", async () => {
    const destinationId = await destination();
    const k = await key();
    const j = await job(destinationId);
    const policy = (await as(owner).write("post", "/backups/retention").send({ name: "Keep", jobId: j.id, keepLast: 2 }).expect(201)).body;
    const run = await successRun(j.id, destinationId, 1);

    const audrey = await member("audrey@example.com", "auditor");
    await confirm(audrey);
    for (const p of ["/backups/destinations", "/backups/keys", "/backups/jobs", "/backups/retention", "/backups/runs"]) await as(audrey).get(p).expect(200);
    await as(audrey).write("post", "/backups/retention/preview").send({ jobId: j.id, keepLast: 1 }).expect(200);

    // built one at a time: supertest closes the shared server when a request ends
    const denied: [() => request.Test, object?][] = [
      [() => as(audrey).write("post", "/backups/destinations"), destinationBody()],
      [() => as(audrey).write("patch", `/backups/destinations/${destinationId}`), { name: "Mine" }],
      [() => as(audrey).write("post", `/backups/destinations/${destinationId}/test`)],
      [() => as(audrey).write("post", `/backups/destinations/${destinationId}/connect`)],
      [() => as(audrey).write("delete", `/backups/destinations/${destinationId}`)],
      [() => as(audrey).write("post", "/backups/keys"), { name: "k", recipient: generateIdentity().recipient }],
      [() => as(audrey).write("post", `/backups/keys/${k.id}/retire`)],
      [() => as(audrey).write("post", "/backups/jobs"), { name: "J", cron: "0 3 * * *", timeZone: "UTC", destinationId, fileName: "other" }],
      [() => as(audrey).write("patch", `/backups/jobs/${j.id}`), { name: "Mine" }],
      [() => as(audrey).write("post", `/backups/jobs/${j.id}/pause`)],
      [() => as(audrey).write("post", `/backups/jobs/${j.id}/resume`)],
      [() => as(audrey).write("post", `/backups/jobs/${j.id}/run`)],
      [() => as(audrey).write("delete", `/backups/jobs/${j.id}`)],
      [() => as(audrey).write("post", "/backups/retention"), { name: "P", jobId: j.id, keepLast: 1 }],
      [() => as(audrey).write("patch", `/backups/retention/${policy.id}`), { name: "Mine" }],
      [() => as(audrey).write("post", `/backups/retention/${policy.id}/pause`)],
      [() => as(audrey).write("post", `/backups/retention/${policy.id}/run`)],
      [() => as(audrey).write("delete", `/backups/retention/${policy.id}`)],
      [() => as(audrey).write("post", "/backups/offline"), {}],
      [() => as(audrey).get(`/backups/runs/${run.id}/download`)],
      [() => as(audrey).get(`/backups/offline/${randomUUID()}/download`)],
    ];
    for (const [req, body] of denied) expect(code(await (body ? req().send(body) : req()).expect(403))).toBe("PERMISSION_DENIED");
    expect((await prisma.backupJob.findUniqueOrThrow({ where: { id: j.id } })).enabled).toBe(true);
    expect(await prisma.backupRun.count()).toBe(1);

    // a backup operator who manages but may not run or take files away
    const bo = await member("bo@example.com", undefined, ["backup.menu.view", "backup.read", "backup.manage"]);
    await confirm(bo);
    expect(code(await as(bo).write("post", `/backups/jobs/${j.id}/run`).expect(403))).toBe("PERMISSION_DENIED");
    expect(code(await as(bo).get(`/backups/runs/${run.id}/download`).expect(403))).toBe("PERMISSION_DENIED");

    const mia = await member("mia@example.com");
    expect(code(await as(mia).get("/backups/runs").expect(403))).toBe("PERMISSION_DENIED");
    expect(code(await as(mia).get(`/backups/offline/${randomUUID()}`).expect(403))).toBe("PERMISSION_DENIED");
  });

  it("an S3 destination keeps working settings: no bucket move while a backup uploads, no untested change, no status change on a rename", async () => {
    const busy = await destination();
    await prisma.backupRun.create({ data: { destinationId: busy, trigger: "MANUAL", status: "RUNNING", fileName: "pm-now.dump" } });
    expect(code(await as(owner).write("patch", `/backups/destinations/${busy}`).send({ config: s3Config(S3_ENDPOINT, "another-bucket") }).expect(409))).toBe("IN_USE");
    expect((await prisma.backupDestination.findUniqueOrThrow({ where: { id: busy } })).config).toMatchObject({ bucket: BUCKET });

    const idle = await destination();
    expect((await as(owner).write("patch", `/backups/destinations/${idle}`).send({ config: s3Config(UNREACHABLE) }).expect(400)).body.error.message).toMatch(/could not be used/);
    expect(await prisma.backupDestination.findUniqueOrThrow({ where: { id: idle } })).toMatchObject({ status: "READY", config: expect.objectContaining({ endpoint: S3_ENDPOINT }) });

    // a rename neither tests nor clears a recorded problem; Test does
    await prisma.backupDestination.update({ where: { id: idle }, data: { status: "ERROR", lastError: "boom" } });
    expect((await as(owner).write("patch", `/backups/destinations/${idle}`).send({ name: "Renamed" }).expect(200)).body).toMatchObject({ status: "ERROR", lastError: "boom" });
    expect((await as(owner).write("post", `/backups/destinations/${idle}/test`).expect(201)).body).toEqual({ ok: true, error: null });
    expect(await prisma.backupDestination.findUniqueOrThrow({ where: { id: idle } })).toMatchObject({ status: "READY", lastError: null });
  });

  it("a refused edit or a stale sign-in never marks a working drive destination as needing sign-in", async () => {
    // OneDrive in another directory refuses the saved sign-in: the edit is refused, the saved destination still works
    const one = await drive("ONEDRIVE", "rt-one");
    jest.spyOn(global, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("login.microsoftonline.com/elsewhere/")) return invalidGrant();
      throw new Error(`unexpected request ${String(input)}`);
    });
    expect((await as(owner).write("patch", `/backups/destinations/${one}`).send({ config: { tenant: "elsewhere" } }).expect(400)).body.error.message).toMatch(/could not be used/);
    expect(await prisma.backupDestination.findUniqueOrThrow({ where: { id: one } })).toMatchObject({ status: "READY", config: { tenant: "common" } });
    jest.restoreAllMocks();

    // a long run started with the old sign-in; someone connected again meanwhile: the run's refusal leaves it READY
    const gd = await drive("GDRIVE", "rt-old");
    const before = await prisma.backupDestination.findUniqueOrThrow({ where: { id: gd } });
    await prisma.backupDestination.update({ where: { id: gd }, data: { secretsCt: service.sealSecrets(gd, { ...CLIENT, refreshToken: "rt-new" }) } });
    jest.spyOn(global, "fetch").mockImplementation(async () => invalidGrant());
    await expect(service.storageFor(before).test()).rejects.toThrow(/Connect/);
    expect(await status(gd)).toBe("READY");
    // the current sign-in refused does mark it
    await expect(service.storageFor(await prisma.backupDestination.findUniqueOrThrow({ where: { id: gd } })).test()).rejects.toThrow(/Connect/);
    expect(await status(gd)).toBe("NEEDS_AUTH");
  });

  it("a drive sign-in that is refused changes nothing, and one that comes back after the destination changed is not kept", async () => {
    const gd = await drive("GDRIVE");
    // never connected: Test says so and it stays "Needs sign-in"
    expect((await as(owner).write("post", `/backups/destinations/${gd}/test`).expect(201)).body).toMatchObject({ ok: false, error: expect.stringMatching(/Connect/) });
    expect(await status(gd)).toBe("NEEDS_AUTH");

    const connect = async () => new URL((await as(owner).write("post", `/backups/destinations/${gd}/connect`).expect(200)).body.url).searchParams.get("state")!;
    await prisma.backupDestination.update({ where: { id: gd }, data: { status: "READY", secretsCt: service.sealSecrets(gd, { ...CLIENT, refreshToken: "rt-0" }) } });
    const cancelled = await http().get(`/api/v1/backups/oauth/callback?state=${await connect()}&error=access_denied`).expect(302);
    expect(cancelled.headers.location).toContain("connectError=");
    expect(await status(gd)).toBe("READY");
    expect((await storedSecrets(gd)).refreshToken).toBe("rt-0");

    // a run renews the token while the person signs in: the new sign-in is dropped and said so, never reported connected
    const state = await connect();
    let sent: Buffer | undefined;
    jest.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const u = String(input);
      if (u.includes("oauth2.googleapis.com/token")) {
        if (String(init?.body).includes("authorization_code")) {
          await prisma.backupDestination.update({ where: { id: gd }, data: { secretsCt: service.sealSecrets(gd, { ...CLIENT, refreshToken: "rt-renewed" }) } });
          return Response.json({ access_token: "at", refresh_token: "rt-from-connect", expires_in: 3600 });
        }
        return Response.json({ access_token: "at", expires_in: 3600 });
      }
      if (u.includes("/drive/v3/files?q=")) return Response.json({ files: [{ id: "folder" }] });
      if (u.includes("uploadType=resumable")) return new Response(null, { headers: { Location: "https://upload.example/s" } });
      if (u === "https://upload.example/s") {
        sent = Buffer.from(init!.body as Uint8Array);
        return Response.json({ id: "t", size: String(sent.length), md5Checksum: createHash("md5").update(sent).digest("hex") });
      }
      if (u.includes("/files/t?alt=media")) return new Response(new Uint8Array(sent!));
      if (u.includes("/files/t")) return new Response(null, { status: 204 });
      throw new Error(`unexpected request ${u}`);
    });
    const back = await http().get(`/api/v1/backups/oauth/callback?state=${state}&code=c`).expect(302);
    expect(new URL(back.headers.location!).searchParams.get("connectError")).toMatch(/changed during the sign-in/);
    expect((await storedSecrets(gd)).refreshToken).toBe("rt-renewed");
    expect(await prisma.auditEvent.count({ where: { action: "backup.destination.connect", outcome: "failure" } })).toBe(2);
  });

  it("retired keys: retired once, never encrypted to, and a job left without an active key fails rather than upload in the clear", async () => {
    const destinationId = await destination();
    const k1 = await key();
    await as(owner).write("post", `/backups/keys/${k1.id}/retire`).expect(204);
    await as(owner).write("post", `/backups/keys/${k1.id}/retire`).expect(204);
    expect(await prisma.auditEvent.count({ where: { action: "backup.key.retire" } })).toBe(1);
    await as(owner).write("post", `/backups/keys/${randomUUID()}/retire`).expect(404);

    const k2 = await key();
    const j = await job(destinationId, { encrypt: true, keyIds: [k2.id] });
    await as(owner).write("post", `/backups/keys/${k2.id}/retire`).expect(204);
    const run = await service.runJob(j.id, "MANUAL", owner.userId);
    expect(run).toMatchObject({ status: "FAILED", encrypted: true, remoteId: null, error: expect.stringMatching(/none of the job's keys is active/) });

    // the job's retired key must be replaced before the job is changed
    expect((await as(owner).write("patch", `/backups/jobs/${j.id}`).send({ name: "Renamed" }).expect(400)).body.error.message).toMatch(/active encryption keys/);
    const k3 = await key();
    expect((await as(owner).write("patch", `/backups/jobs/${j.id}`).send({ name: "Renamed", keyIds: [k3.id] }).expect(200)).body).toMatchObject({ encrypt: true, keyIds: [k3.id] });

    // turning encryption on for a job that has no key is refused
    const plain = await job(destinationId);
    expect((await as(owner).write("patch", `/backups/jobs/${plain.id}`).send({ encrypt: true }).expect(400)).body.error.message).toMatch(/active encryption keys/);
    expect((await as(owner).write("patch", `/backups/jobs/${plain.id}`).send({ encrypt: false, keyIds: [k3.id] }).expect(200)).body.keyIds).toEqual([]);
  });

  it("a paused job never runs on its schedule, an edit keeps it paused, and one job runs once at a time", async () => {
    const destinationId = await destination();
    const j = await job(destinationId);
    await as(owner).write("post", `/backups/jobs/${j.id}/pause`).expect(201);
    await prisma.backupJob.update({ where: { id: j.id }, data: { nextRunAt: new Date(Date.now() - 86_400_000) } });
    const scheduler = app.get(BackupScheduler);
    await Promise.all(await scheduler.tick());
    expect(await prisma.backupRun.count({ where: { jobId: j.id } })).toBe(0);
    expect((await as(owner).write("patch", `/backups/jobs/${j.id}`).send({ cron: "0 3 * * *" }).expect(200)).body).toMatchObject({ enabled: false, nextRunAt: null, upcoming: [] });

    // the scheduler read the job just before it was paused: it does not give the paused job a next run
    const row = await prisma.backupJob.findUniqueOrThrow({ where: { id: j.id } });
    const stale = jest.spyOn(prisma.backupJob, "findMany").mockResolvedValueOnce([{ ...row, enabled: true, nextRunAt: null }] as never);
    await Promise.all(await scheduler.tick());
    expect(stale).toHaveBeenCalled();
    expect(await prisma.backupJob.findUniqueOrThrow({ where: { id: j.id } })).toMatchObject({ enabled: false, nextRunAt: null });

    // a run in progress (here, its lock) refuses another one and leaves the lock alone
    await confirm(owner);
    await redis().set(`backup:lock:job:${j.id}`, "held", "PX", 60_000);
    try {
      expect(code(await as(owner).write("post", `/backups/jobs/${j.id}/run`).expect(409))).toBe("ALREADY_RUNNING");
      expect(await redis().get(`backup:lock:job:${j.id}`)).toBe("held");
    } finally {
      await redis().del(`backup:lock:job:${j.id}`);
    }
    await as(owner).write("post", `/backups/jobs/${randomUUID()}/run`).expect(404);

    // deleting the job takes its policies; its history stays
    const policy = (await as(owner).write("post", "/backups/retention").send({ name: "Keep", jobId: j.id, keepLast: 2 }).expect(201)).body;
    const run = await successRun(j.id, destinationId, 1);
    await as(owner).write("delete", `/backups/jobs/${j.id}`).expect(204);
    expect(await prisma.backupRetention.findUnique({ where: { id: policy.id } })).toBeNull();
    expect(await prisma.backupRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ jobId: null, destinationId });
  });

  it("retention: a paused policy waits, one run at a time, at least one rule, and files of a deleted destination are never marked deleted", async () => {
    const old = await destination();
    const j = await job(old);
    const runs = [await successRun(j.id, old, 1), await successRun(j.id, old, 2), await successRun(j.id, old, 3)];
    // the job moves to a new destination; the old one, used by no job, can be deleted, and its files stay where they are
    const next = await destination();
    await as(owner).write("patch", `/backups/jobs/${j.id}`).send({ destinationId: next }).expect(200);
    await as(owner).write("delete", `/backups/destinations/${old}`).expect(204);
    expect(code(await as(owner).get(`/backups/runs/${runs[0]!.id}/download`).expect(409))).toBe("DESTINATION_GONE");

    const policy = (await as(owner).write("post", "/backups/retention").send({ name: "Keep one", jobId: j.id, keepLast: 1, minKeep: 1 }).expect(201)).body;
    await as(owner).write("post", `/backups/retention/${policy.id}/pause`).expect(201);
    await prisma.backupRetention.update({ where: { id: policy.id }, data: { nextRunAt: new Date(Date.now() - 86_400_000) } });
    await Promise.all(await app.get(BackupScheduler).tick());
    expect((await prisma.backupRetention.findUniqueOrThrow({ where: { id: policy.id } })).lastRunAt).toBeNull();

    // run by hand while paused: nothing can be deleted at a destination that is gone, and nothing is recorded as deleted
    const result = (await as(owner).write("post", `/backups/retention/${policy.id}/run`).expect(200)).body;
    expect(result).toMatchObject({ deleted: 0, kept: 1 });
    expect(result.errors).toHaveLength(2);
    expect(result.errors.join()).toMatch(/destination was deleted/);
    expect(await prisma.backupRun.count({ where: { deletedAt: { not: null } } })).toBe(0);

    await redis().set(`backup:lock:retention:${policy.id}`, "held", "PX", 60_000);
    try {
      expect(code(await as(owner).write("post", `/backups/retention/${policy.id}/run`).expect(409))).toBe("ALREADY_RUNNING");
    } finally {
      await redis().del(`backup:lock:retention:${policy.id}`);
    }
    expect((await as(owner).write("patch", `/backups/retention/${policy.id}`).send({ keepLast: null }).expect(400)).body.error.message).toMatch(/at least one rule/);
    expect((await as(owner).write("post", "/backups/retention").send({ name: "Nobody's", jobId: randomUUID(), keepLast: 1 }).expect(400)).body.error.message).toMatch(/Choose a job/);
    // another job's preview sees none of these files
    const other = await job(next);
    expect((await as(owner).write("post", "/backups/retention/preview").send({ jobId: other.id, keepLast: 1, minKeep: 1 }).expect(200)).body).toMatchObject({ keep: [], remove: [] });
  });

  it("downloads only a finished, kept file that is still at its destination, after a fresh password", async () => {
    const destinationId = await destination();
    const storage = service.storageFor(await prisma.backupDestination.findUniqueOrThrow({ where: { id: destinationId } }));
    const dir = mkdtempSync(join(tmpdir(), "pm-flows-"));
    const content = Buffer.from(`backup ${randomUUID()}`);
    writeFileSync(join(dir, "f"), content);
    const { remoteId } = await storage.put(join(dir, "f"), `flows-${randomUUID()}.dump`);
    const kept = await prisma.backupRun.update({ where: { id: (await successRun(null, destinationId, 1, remoteId)).id }, data: { sizeBytes: BigInt(content.length) } });
    const deleted = await prisma.backupRun.update({ where: { id: (await successRun(null, destinationId, 2, remoteId)).id }, data: { deletedAt: new Date(), deletedBy: "retention:x" } });
    const failed = await prisma.backupRun.create({ data: { destinationId, trigger: "MANUAL", status: "FAILED", fileName: "f.dump", error: "boom" } });
    const gone = await successRun(null, destinationId, 3, `pm/flows/missing-${randomUUID()}.dump`);

    const fresh = await login(owner.email, owner.authKey);
    expect(code(await as(fresh).get(`/backups/runs/${kept.id}/download`).expect(403))).toBe("STEP_UP_REQUIRED");
    await confirm(fresh);
    expect((await as(fresh).get(`/backups/runs/${kept.id}/download`).buffer(true).parse(binary).expect(200)).body).toEqual(content);
    await as(fresh).get(`/backups/runs/${deleted.id}/download`).expect(404);
    await as(fresh).get(`/backups/runs/${failed.id}/download`).expect(404);
    await as(fresh).get(`/backups/runs/${randomUUID()}/download`).expect(404);
    expect(code(await as(fresh).get(`/backups/runs/${gone.id}/download`).expect(404))).toBe("FILE_GONE");
    expect(await prisma.auditEvent.count({ where: { action: "backup.file.download" } })).toBe(1);
  });

  it("offline backups: active keys only, one at a time, seen and downloaded only by the person who made it, when ready", async () => {
    await confirm(owner);
    const retired = await key();
    await as(owner).write("post", `/backups/keys/${retired.id}/retire`).expect(204);
    expect((await as(owner).write("post", "/backups/offline").send({ encrypt: true, keyIds: [retired.id] }).expect(400)).body.error.message).toMatch(/active encryption keys/);

    await redis().set("backup:lock:offline", "held", "PX", 60_000);
    try {
      expect(code(await as(owner).write("post", "/backups/offline").send({}).expect(409))).toBe("ALREADY_RUNNING");
    } finally {
      await redis().del("backup:lock:offline");
    }

    const id = randomUUID();
    const state = { id, userId: owner.userId, status: "RUNNING", fileName: "offline-backup.dump", startedAt: new Date().toISOString(), encrypted: false, keyFingerprints: [] };
    await redis().set(`backup:offline:${id}`, JSON.stringify(state), "EX", 60);
    try {
      const bo = await member("bo@example.com", undefined, ["backup.menu.view", "backup.read", "backup.download"]);
      await confirm(bo);
      await as(bo).get(`/backups/offline/${id}`).expect(404);
      await as(bo).get(`/backups/offline/${id}/download`).expect(404);
      expect((await as(owner).get(`/backups/offline/${id}`).expect(200)).body).toEqual({ ...state, userId: undefined });
      await as(owner).get(`/backups/offline/${id}/download`).expect(404);
      // "ready", but the file is gone (expired, or another instance's)
      await redis().set(`backup:offline:${id}`, JSON.stringify({ ...state, status: "READY", size: 1, sha256: "0".repeat(64) }), "EX", 60);
      await as(owner).get(`/backups/offline/${id}/download`).expect(404);
      expect(await prisma.auditEvent.count({ where: { action: "backup.offline.download" } })).toBe(0);
    } finally {
      await redis().del(`backup:offline:${id}`);
    }
  });

  it("the setup-page restore closes once setup is done, even for an upload started before, and waits for a running restore", async () => {
    await resetState(app);
    await service.ensureKeyCheck();
    const { uploadId } = (await post("/setup/restore/uploads").expect(201)).body;
    const put = (offset: number) => http().put(`/api/v1/setup/restore/uploads/${uploadId}?offset=${offset}`).set("Origin", ORIGIN).set(SETUP).set("Content-Type", "application/octet-stream").send(Buffer.from("piece"));
    await put(0).expect(200);
    await post("/setup").send(keyMaterial("someone@example.com")).expect(201);
    expect(code(await put(5).expect(409))).toBe("SETUP_COMPLETED");
    expect(code(await post("/setup/restore").send({ uploadId }).expect(409))).toBe("SETUP_COMPLETED");

    await resetState(app);
    await service.ensureKeyCheck();
    const second = (await post("/setup/restore/uploads").expect(201)).body.uploadId;
    await redis().set(RESTORE_LOCK, "held", "EX", 60);
    try {
      expect(code(await post("/setup").send(keyMaterial("someone@example.com")).expect(409))).toBe("ALREADY_RUNNING");
      expect(code(await post("/setup/restore").send({ uploadId: second }).expect(409))).toBe("ALREADY_RUNNING");
      expect(await redis().get(RESTORE_LOCK)).toBe("held");
    } finally {
      await redis().del(RESTORE_LOCK);
    }
    expect((await http().get("/api/v1/setup/status").expect(200)).body).toEqual({ setupRequired: true });
  });
});
