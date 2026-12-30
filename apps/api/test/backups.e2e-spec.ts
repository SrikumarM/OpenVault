import "reflect-metadata";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateBucketCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { decryptFile, generateIdentity } from "../src/backups/age";
import { BackupScheduler } from "../src/backups/backup-scheduler";
import { BackupService } from "../src/backups/backup.service";
import { restore, verify } from "../src/backups/pg";
import { APP_CONFIG, type AppConfig } from "../src/common/config";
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

// A throwaway S3-compatible store (SeaweedFS in the test helper). It accepts any credentials.
const S3_ENDPOINT = process.env.TEST_S3_ENDPOINT ?? "http://127.0.0.1:18334";
const BUCKET = "pm-backup-test";
const s3 = new S3Client({ region: "us-east-1", endpoint: S3_ENDPOINT, forcePathStyle: true, credentials: { accessKeyId: "test", secretAccessKey: "test-secret-value" } });
const S3_SECRET = "s3-secret-never-returned";
// Nothing listens on port 1, so a destination there fails fast (SeaweedFS would create a missing bucket on its own).
const UNREACHABLE = "http://127.0.0.1:1";
const destinationBody = (endpoint = S3_ENDPOINT) => ({
  name: `Store ${randomUUID().slice(0, 8)}`,
  kind: "S3",
  config: { endpoint, region: "us-east-1", bucket: BUCKET, prefix: "pm/test", forcePathStyle: true },
  secrets: { accessKeyId: "test", secretAccessKey: S3_SECRET },
});

// pg_dump, pg_restore and psql are in the server image; on a machine without them the dump-and-restore cases are skipped.
const HAS_PG = spawnSync("pg_dump", ["--version"]).status === 0;
// CI must run these: a missing pg_dump or build fails there instead of skipping quietly
const withPg = HAS_PG || process.env.CI ? it : it.skip;
// The restore command runs compiled, as in the image (`pnpm build` first).
const CLI = join(__dirname, "..", "dist", "backups", "restore-cli.js");
const withCli = (HAS_PG && existsSync(CLI)) || process.env.CI ? it : it.skip;
const cli = (...args: string[]) =>
  new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: process.env });
    let out = "";
    p.stdout.on("data", (d: Buffer) => (out += d.toString()));
    p.stderr.on("data", (d: Buffer) => (out += d.toString()));
    p.on("close", (code) => resolve({ code, out }));
  });

/** Database backups (ADR-019): who may do what, destinations, jobs, runs, retention and first-run restore. */
describe("database backups", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orgId: string;
  let owner: Session;
  let ownerKm: ReturnType<typeof keyMaterial>;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);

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
  async function destination(s = owner): Promise<string> {
    await confirm(s);
    return (await as(s).write("post", "/backups/destinations").send(destinationBody()).expect(201)).body.id;
  }
  /** "Run now" answers before the run starts: wait for the job's run to appear and finish. */
  async function settle(jobId: string): Promise<void> {
    for (let i = 0; i < 600; i++) {
      const runs = await prisma.backupRun.findMany({ where: { jobId }, select: { status: true } });
      if (runs.length > 0 && runs.every((r) => r.status !== "RUNNING")) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("backup still running");
  }

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET })).catch(() => undefined); // kept between runs
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    await app.get(BackupService).ensureKeyCheck();
    ownerKm = keyMaterial("owner@example.com");
    await post("/setup").send(ownerKm).expect(201);
    owner = await login(ownerKm.email, ownerKm.authKey);
    orgId = (await prisma.organization.findFirstOrThrow()).id;
  });

  it("follows the backup permissions: members see nothing, auditors look, admins run, owners and backup roles manage", async () => {
    const mia = await member("mia@example.com");
    expect(code(await as(mia).get("/backups/jobs").expect(403))).toBe("PERMISSION_DENIED");

    const audrey = await member("audrey@example.com", "auditor");
    await as(audrey).get("/backups/jobs").expect(200);
    await confirm(audrey);
    expect(code(await as(audrey).write("post", "/backups/keys").send({ name: "k", recipient: generateIdentity().recipient }).expect(403))).toBe("PERMISSION_DENIED");

    // changing anything needs a recent password re-entry
    expect(code(await as(owner).write("post", "/backups/keys").send({ name: "k", recipient: generateIdentity().recipient }).expect(403))).toBe("STEP_UP_REQUIRED");
    await confirm(owner);
    await as(owner).write("post", "/backups/keys").send({ name: "k", recipient: generateIdentity().recipient }).expect(201);

    // Admin holds everything but the critical permissions: it may run a job, not change one or take a file away
    const adam = await member("adam@example.com", "admin");
    await confirm(adam);
    expect(code(await as(adam).write("post", "/backups/keys").send({ name: "k2", recipient: generateIdentity().recipient }).expect(403))).toBe("PERMISSION_DENIED");
    const destinationId = await destination();
    const job = (await as(owner).write("post", "/backups/jobs").send({ name: "Nightly", cron: "0 2 * * *", timeZone: "UTC", destinationId, fileName: "pm" }).expect(201)).body;
    await as(adam).write("post", `/backups/jobs/${job.id}/run`).expect(202);
    await settle(job.id);

    // an organization can make "Backup operators"
    const bo = await member("bo@example.com", undefined, ["backup.menu.view", "backup.read", "backup.manage"]);
    await confirm(bo);
    await as(bo).write("post", `/backups/jobs/${job.id}/pause`).expect(201);
    const menu = (await as(bo).get("/me/manifest").expect(200)).body;
    expect(JSON.stringify(menu.nodes)).toContain('"/backups"');
  });

  it("tests a destination before saving it and never returns its credentials", async () => {
    await confirm(owner);
    const bad = await as(owner).write("post", "/backups/destinations").send(destinationBody(UNREACHABLE)).expect(400);
    expect(bad.body.error.message).toMatch(/could not be used/);
    expect(await prisma.backupDestination.count()).toBe(0);

    const created = await as(owner).write("post", "/backups/destinations").send(destinationBody()).expect(201);
    expect(created.body).toMatchObject({ status: "READY", hasSecrets: true });
    const list = await as(owner).get("/backups/destinations").expect(200);
    expect(JSON.stringify([created.body, list.body])).not.toContain(S3_SECRET);
    const stored = await prisma.backupDestination.findFirstOrThrow();
    expect(stored.secretsCt!.toString("latin1")).not.toContain(S3_SECRET);

    // renaming keeps the stored credentials; testing still works
    await as(owner).write("patch", `/backups/destinations/${stored.id}`).send({ name: "Renamed" }).expect(200);
    expect((await as(owner).write("post", `/backups/destinations/${stored.id}/test`).expect(201)).body).toEqual({ ok: true, error: null });

    // the history keeps object names only, so a destination holding backups cannot move to another bucket
    await prisma.backupRun.create({ data: { destinationId: stored.id, trigger: "MANUAL", status: "SUCCESS", fileName: "pm.dump", remoteId: "pm/test/pm.dump" } });
    const moved = { ...destinationBody().config, bucket: "another-bucket" };
    expect(code(await as(owner).write("patch", `/backups/destinations/${stored.id}`).send({ config: moved }).expect(409))).toBe("IN_USE");
  });

  it("connects a Google Drive destination through its sign-in, once per sign-in, keeping the tokens sealed", async () => {
    await confirm(owner);
    const body = { name: "Drive", kind: "GDRIVE", config: { folderName: "Keepass backups" }, secrets: { clientId: "cid.apps.googleusercontent.com", clientSecret: "GOCSPX-never-returned" } };
    const created = (await as(owner).write("post", "/backups/destinations").send(body).expect(201)).body;
    expect(created).toMatchObject({ kind: "GDRIVE", status: "NEEDS_AUTH", hasSecrets: true });
    expect(JSON.stringify(created)).not.toContain("GOCSPX");
    expect((await as(owner).write("post", "/backups/destinations").send({ ...body, name: "Bad", config: { folderName: "a/b" } }).expect(400)).body.error.message).toMatch(/folderName/);

    const { url } = (await as(owner).write("post", `/backups/destinations/${created.id}/connect`).expect(200)).body;
    const signIn = new URL(url);
    expect(signIn.searchParams.get("client_id")).toBe("cid.apps.googleusercontent.com");
    expect(signIn.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/v1/backups/oauth/callback`);
    const state = signIn.searchParams.get("state")!;

    // a forged or unknown state changes nothing
    const forged = await http().get("/api/v1/backups/oauth/callback?state=forged&code=c").expect(302);
    expect(forged.headers.location).toContain("connectError=");

    // Google, faked: the test file the destination check uploads comes back as it was sent
    const tokenRequests: string[] = [];
    let sent: Buffer | undefined;
    const fake = jest.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const u = String(input);
      if (u.includes("oauth2.googleapis.com/token")) {
        tokenRequests.push(String(init?.body));
        return Response.json({ access_token: "at", refresh_token: "1//refresh-never-stored-plain", expires_in: 3600 });
      }
      if (u.includes("/drive/v3/files?q=")) return Response.json({ files: [{ id: "folder" }] });
      if (u.includes("uploadType=resumable")) return new Response(null, { headers: { Location: "https://upload.example/s" } });
      if (u === "https://upload.example/s") {
        sent = Buffer.from(init!.body as Uint8Array);
        return Response.json({ id: "test-file", size: String(sent.length), md5Checksum: createHash("md5").update(sent).digest("hex") });
      }
      if (u.includes("/files/test-file?alt=media")) return new Response(new Uint8Array(sent!));
      if (u.includes("/files/test-file") && init?.method === "DELETE") return new Response(null, { status: 204 });
      throw new Error(`unexpected request ${u}`);
    });
    try {
      const back = await http().get(`/api/v1/backups/oauth/callback?state=${state}&code=the-code`).expect(302);
      expect(back.headers.location).toBe(`${ORIGIN}/backups?section=destinations&connected=Drive`);
      expect(Object.fromEntries(new URLSearchParams(tokenRequests[0]))).toMatchObject({ grant_type: "authorization_code", code: "the-code", code_verifier: expect.any(String) });
      // the state works once
      expect((await http().get(`/api/v1/backups/oauth/callback?state=${state}&code=the-code`).expect(302)).headers.location).toContain("connectError=");
    } finally {
      fake.mockRestore();
    }
    const d = await prisma.backupDestination.findUniqueOrThrow({ where: { id: created.id } });
    expect(d).toMatchObject({ status: "READY", lastError: null });
    expect(d.secretsCt!.toString("latin1")).not.toContain("refresh-never-stored-plain");
    expect(await prisma.auditEvent.count({ where: { action: "backup.destination.connect", outcome: "success" } })).toBe(1);

    // a new app registration needs a new sign-in; S3 never signs in
    expect((await as(owner).write("patch", `/backups/destinations/${created.id}`).send({ secrets: { clientId: "other", clientSecret: "x" } }).expect(200)).body.status).toBe("NEEDS_AUTH");
    expect((await as(owner).write("patch", `/backups/destinations/${created.id}`).send({ config: { bucket: "b" } }).expect(400)).body.error.message).toMatch(/^config/);
    const s3 = await destination();
    await as(owner).write("post", `/backups/destinations/${s3}/connect`).expect(400);
  });

  it("creates, pauses, resumes and deletes jobs, refusing schedules and keys that do not work", async () => {
    const destinationId = await destination();
    const base = { name: "Hourly", cron: "0 * * * *", timeZone: "Asia/Kolkata", destinationId, fileName: "pm-prod", suffix: "TIMESTAMP_UNIQUE" };
    expect((await as(owner).write("post", "/backups/jobs").send({ ...base, cron: "*/5 * * * *" }).expect(400)).body.error.message).toMatch(/15 minutes/);
    expect((await as(owner).write("post", "/backups/jobs").send({ ...base, timeZone: "Nowhere/City" }).expect(400)).body.error.message).toMatch(/timeZone|time zone/i);

    const key = (await as(owner).write("post", "/backups/keys").send({ name: "Ops", recipient: generateIdentity().recipient }).expect(201)).body;
    await as(owner).write("post", `/backups/keys/${key.id}/retire`).expect(204);
    expect((await as(owner).write("post", "/backups/jobs").send({ ...base, encrypt: true, keyIds: [key.id] }).expect(400)).body.error.message).toMatch(/active encryption keys/);
    // a key a job encrypts to cannot be deleted; an unused one can
    const used = (await as(owner).write("post", "/backups/keys").send({ name: "Used", recipient: generateIdentity().recipient }).expect(201)).body;
    const usedJob = (await as(owner).write("post", "/backups/jobs").send({ ...base, fileName: "used-key", encrypt: true, keyIds: [used.id] }).expect(201)).body;
    expect(code(await as(owner).write("delete", `/backups/keys/${used.id}`).expect(409))).toBe("IN_USE");
    await as(owner).write("delete", `/backups/jobs/${usedJob.id}`).expect(204);
    await as(owner).write("delete", `/backups/keys/${used.id}`).expect(204);
    await as(owner).write("delete", `/backups/keys/${key.id}`).expect(204);
    await as(owner).write("delete", `/backups/keys/${key.id}`).expect(404);

    const job = (await as(owner).write("post", "/backups/jobs").send(base).expect(201)).body;
    expect(job).toMatchObject({ enabled: true, destinationName: expect.any(String) });
    // a second job writing the same names would overwrite the first one's files, and its retention delete them
    expect((await as(owner).write("post", "/backups/jobs").send({ ...base, name: "Daily" }).expect(400)).body.error.message).toMatch(/file name/);
    expect(job.upcoming).toHaveLength(3);
    expect(new Date(job.nextRunAt).getTime()).toBeGreaterThan(Date.now());

    expect((await as(owner).write("post", `/backups/jobs/${job.id}/pause`).expect(201)).body).toMatchObject({ enabled: false, nextRunAt: null });
    expect((await as(owner).write("post", `/backups/jobs/${job.id}/resume`).expect(201)).body.enabled).toBe(true);
    expect(code(await as(owner).write("delete", `/backups/destinations/${destinationId}`).expect(409))).toBe("IN_USE");
    await as(owner).write("delete", `/backups/jobs/${job.id}`).expect(204);
    await as(owner).write("delete", `/backups/destinations/${destinationId}`).expect(204);
    const actions = (await prisma.auditEvent.findMany({ where: { action: { startsWith: "backup." } }, select: { action: true } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["backup.job.create", "backup.job.pause", "backup.job.resume", "backup.job.delete", "backup.key.retire", "backup.destination.delete"]));
  });

  it("records a failed run and tells the people who manage backups, once", async () => {
    const destinationId = await destination();
    const job = (await as(owner).write("post", "/backups/jobs").send({ name: "Nightly", cron: "0 2 * * *", timeZone: "UTC", destinationId, fileName: "pm" }).expect(201)).body;
    // the store goes away, so the upload (or, without the client tools, the dump) fails
    await prisma.backupDestination.update({ where: { id: destinationId }, data: { config: destinationBody(UNREACHABLE).config } });
    const service = app.get(BackupService);
    const first = await service.runJob(job.id, "MANUAL", owner.userId);
    await service.runJob(job.id, "MANUAL", owner.userId);
    expect(first.status).toBe("FAILED");
    expect(first.error).toBeTruthy();
    expect(await prisma.notification.count({ where: { userId: owner.userId, kind: "backup.failed" } })).toBe(1);
    expect((await prisma.backupJob.findUniqueOrThrow({ where: { id: job.id } })).lastStatus).toBe("FAILED");
  });

  withPg("dumps, encrypts and uploads; the file matches its checksum and opens with the private key", async () => {
    const destinationId = await destination();
    const { identity, recipient } = generateIdentity();
    const key = (await as(owner).write("post", "/backups/keys").send({ name: "Ops", recipient }).expect(201)).body;
    const job = (await as(owner).write("post", "/backups/jobs").send({ name: "Nightly", cron: "0 2 * * *", timeZone: "UTC", destinationId, fileName: "pm-prod", encrypt: true, keyIds: [key.id] }).expect(201)).body;

    await as(owner).write("post", `/backups/jobs/${job.id}/run`).expect(202);
    await settle(job.id);
    const run = await prisma.backupRun.findFirstOrThrow({ where: { jobId: job.id } });
    expect(run).toMatchObject({ status: "SUCCESS", trigger: "MANUAL", encrypted: true, keyFingerprints: [key.fingerprint] });
    expect(run.fileName).toMatch(/^pm-prod-\d{8}-\d{6}Z\.dump\.age$/);
    expect(run.schemaVersion).toBe("20261029090000_backups");
    await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: `pm/test/${run.fileName}` }));

    // downloading takes its own critical permission and a fresh password
    const adam = await member("adam@example.com", "admin");
    await confirm(adam);
    expect(code(await as(adam).get(`/backups/runs/${run.id}/download`).expect(403))).toBe("PERMISSION_DENIED");
    const file = await as(owner).get(`/backups/runs/${run.id}/download`).buffer(true).parse((res, done) => {
      const parts: Buffer[] = [];
      res.on("data", (d: Buffer) => parts.push(d));
      res.on("end", () => done(null, Buffer.concat(parts)));
    }).expect(200);
    const bytes = file.body as Buffer;
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(run.sha256);

    const dir = mkdtempSync(join(tmpdir(), "pm-backup-e2e-"));
    writeFileSync(join(dir, "f.age"), bytes);
    await decryptFile(join(dir, "f.age"), join(dir, "f.dump"), identity);
    await verify(join(dir, "f.dump"));
    expect((await as(owner).get("/backups/runs").expect(200)).body).toMatchObject({ total: 1, runs: [{ id: run.id, sizeBytes: bytes.length }] });
  });

  withPg("makes an offline backup for its own person to download, encrypted, without a job or a destination", async () => {
    const { identity, recipient } = generateIdentity();
    await confirm(owner);
    const key = (await as(owner).write("post", "/backups/keys").send({ name: "Laptop", recipient }).expect(201)).body;
    const adam = await member("adam@example.com", "admin");
    await confirm(adam);
    expect(code(await as(adam).write("post", "/backups/offline").send({}).expect(403))).toBe("PERMISSION_DENIED");
    expect((await as(owner).write("post", "/backups/offline").send({ encrypt: true, keyIds: [] }).expect(400)).body.error.message).toMatch(/keyIds/);

    const { id } = (await as(owner).write("post", "/backups/offline").send({ encrypt: true, keyIds: [key.id] }).expect(202)).body;
    let state: { status: string; fileName: string; sha256: string; size: number; userId?: string } = { status: "RUNNING" } as never;
    for (let i = 0; i < 600 && state.status === "RUNNING"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      state = (await as(owner).get(`/backups/offline/${id}`).expect(200)).body;
    }
    expect(state).toMatchObject({ status: "READY", encrypted: true, keyFingerprints: [key.fingerprint] });
    expect(state.fileName).toMatch(/^offline-backup-\d{8}-\d{6}Z\.dump\.age$/);
    expect(state.userId).toBeUndefined();

    // only the person who made it sees it; nothing lands in the history
    const bo = await member("bo@example.com", undefined, ["backup.menu.view", "backup.read", "backup.download"]);
    await confirm(bo);
    await as(bo).get(`/backups/offline/${id}/download`).expect(404);
    const file = await as(owner).get(`/backups/offline/${id}/download`).buffer(true).parse((res, done) => {
      const parts: Buffer[] = [];
      res.on("data", (d: Buffer) => parts.push(d));
      res.on("end", () => done(null, Buffer.concat(parts)));
    }).expect(200);
    const bytes = file.body as Buffer;
    expect(bytes.length).toBe(state.size);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(state.sha256);
    const dir = mkdtempSync(join(tmpdir(), "pm-offline-e2e-"));
    writeFileSync(join(dir, "f.age"), bytes);
    await decryptFile(join(dir, "f.age"), join(dir, "f.dump"), identity);
    await verify(join(dir, "f.dump"));
    expect(await prisma.backupRun.count()).toBe(0);
    const actions = (await prisma.auditEvent.findMany({ where: { action: { startsWith: "backup.offline" } }, select: { action: true } })).map((a) => a.action);
    expect(actions.sort()).toEqual(["backup.offline.create", "backup.offline.download"]);
  });

  withPg("runs what is due on the schedule, once, and moves the next run forward", async () => {
    const destinationId = await destination();
    const job = (await as(owner).write("post", "/backups/jobs").send({ name: "Nightly", cron: "0 2 * * *", timeZone: "UTC", destinationId, fileName: "pm" }).expect(201)).body;
    await prisma.backupJob.update({ where: { id: job.id }, data: { nextRunAt: new Date(Date.now() - 3 * 86_400_000) } }); // missed three days
    const scheduler = app.get(BackupScheduler);
    const [started, again] = await Promise.all([scheduler.tick(), scheduler.tick()]);
    await Promise.all([...started, ...again]);
    expect(await prisma.backupRun.count({ where: { jobId: job.id, trigger: "SCHEDULE", status: "SUCCESS" } })).toBe(1);
    expect((await prisma.backupJob.findUniqueOrThrow({ where: { id: job.id } })).nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("deletes only the job's own older files, keeps the minimum, and stops after a failed backup", async () => {
    const destinationId = await destination();
    const job = (await as(owner).write("post", "/backups/jobs").send({ name: "Nightly", cron: "0 2 * * *", timeZone: "UTC", destinationId, fileName: "pm" }).expect(201)).body;
    const storage = app.get(BackupService).storageFor(await prisma.backupDestination.findUniqueOrThrow({ where: { id: destinationId } }));
    const dir = mkdtempSync(join(tmpdir(), "pm-retention-"));
    writeFileSync(join(dir, "f"), "x");
    const runs = [];
    for (let day = 1; day <= 5; day++) {
      const name = `pm-day${day}.dump`;
      // day 2's file is already gone from the store
      const { remoteId } = day === 2 ? { remoteId: `pm/test/${name}` } : await storage.put(join(dir, "f"), name);
      runs.push(await prisma.backupRun.create({ data: { jobId: job.id, destinationId, trigger: "SCHEDULE", status: "SUCCESS", startedAt: new Date(Date.UTC(2026, 9, day, 2)), finishedAt: new Date(), fileName: name, remoteId } }));
    }
    // a file the app did not make, in the same folder, is never touched
    await storage.put(join(dir, "f"), "someone-elses.dump");

    const policy = (await as(owner).write("post", "/backups/retention").send({ name: "Keep two", jobId: job.id, keepLast: 2, minKeep: 1 }).expect(201)).body;
    const preview = (await as(owner).write("post", "/backups/retention/preview").send({ jobId: job.id, keepLast: 2, minKeep: 1 }).expect(200)).body;
    expect(preview.remove.map((r: { fileName: string }) => r.fileName)).toEqual(["pm-day3.dump", "pm-day2.dump", "pm-day1.dump"]);

    // a failed latest backup holds retention back
    const failed = await prisma.backupRun.create({ data: { jobId: job.id, destinationId, trigger: "SCHEDULE", status: "FAILED", startedAt: new Date(Date.UTC(2026, 9, 6, 2)), error: "boom" } });
    expect((await as(owner).write("post", `/backups/retention/${policy.id}/run`).expect(200)).body).toMatchObject({ deleted: 0, skipped: expect.stringMatching(/failed/) });
    await prisma.backupRun.delete({ where: { id: failed.id } });

    const result = (await as(owner).write("post", `/backups/retention/${policy.id}/run`).expect(200)).body;
    expect(result).toMatchObject({ deleted: 3, kept: 2, missing: 1, errors: [] });
    const left = await prisma.backupRun.findMany({ where: { deletedAt: null }, orderBy: { startedAt: "asc" } });
    expect(left.map((r) => r.fileName)).toEqual(["pm-day4.dump", "pm-day5.dump"]);
    expect((await prisma.backupRun.findUniqueOrThrow({ where: { id: runs[0]!.id } })).deletedBy).toBe(`retention:${policy.id}`);
    await expect(s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: "pm/test/pm-day1.dump" }))).rejects.toBeTruthy();
    await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: "pm/test/someone-elses.dump" }));
    await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: "pm/test/pm-day5.dump" }));

    await as(owner).write("post", `/backups/retention/${policy.id}/pause`).expect(201);
    expect((await as(owner).get("/backups/retention").expect(200)).body.policies[0]).toMatchObject({ enabled: false, nextRunAt: null });
  });

  withPg("restores a backup on a fresh server from the setup page, and only there", async () => {
    // make an encrypted backup of a server in use
    const destinationId = await destination();
    const { identity, recipient } = generateIdentity();
    const key = (await as(owner).write("post", "/backups/keys").send({ name: "Ops", recipient }).expect(201)).body;
    const job = (await as(owner).write("post", "/backups/jobs").send({ name: "Nightly", cron: "0 2 * * *", timeZone: "UTC", destinationId, fileName: "pm", encrypt: true, keyIds: [key.id] }).expect(201)).body;
    const run = await app.get(BackupService).runJob(job.id, "MANUAL", owner.userId);
    expect(run.status).toBe("SUCCESS");
    const chunks: Buffer[] = [];
    for await (const c of await app.get(BackupService).storageFor((await prisma.backupDestination.findUniqueOrThrow({ where: { id: destinationId } }))).get(run.remoteId!)) chunks.push(c as Buffer);
    const file = Buffer.concat(chunks);

    // a server in use cannot be overwritten from the browser
    expect(code(await post("/setup/restore/uploads").expect(409))).toBe("SETUP_COMPLETED");

    // the new server: empty, same AUDIT_HMAC_KEY
    await resetState(app);
    await app.get(BackupService).ensureKeyCheck();
    const { uploadId } = (await post("/setup/restore/uploads").expect(201)).body;
    const put = (offset: number, part: Buffer) => http().put(`/api/v1/setup/restore/uploads/${uploadId}?offset=${offset}`).set("Origin", ORIGIN).set(SETUP).set("Content-Type", "application/octet-stream").send(part);
    // more pieces than the setup rate limit allows requests: pieces have their own counter
    const piece = Math.ceil(file.length / 12);
    for (let offset = 0; offset < file.length; offset += piece) {
      expect((await put(offset, file.subarray(offset, offset + piece)).expect(200)).body.size).toBe(Math.min(file.length, offset + piece));
      if (offset === 0) expect(code(await put(0, file.subarray(0, piece)).expect(409))).toBe("OFFSET_MISMATCH"); // a repeated piece is not doubled
    }

    expect(code(await post("/setup/restore").send({ uploadId }).expect(400))).toBe("KEY_REQUIRED");
    expect(code(await post("/setup/restore").send({ uploadId, identity: generateIdentity().identity }).expect(400))).toBe("KEY_INVALID");
    expect((await post("/setup/restore").send({ uploadId, identity }).expect(201)).body).toEqual({ users: 1, vaults: 0 });

    // the old organization is back: the owner signs in with the old password, and setup is closed again
    await login(ownerKm.email, ownerKm.authKey);
    expect((await http().get("/api/v1/setup/status").expect(200)).body).toEqual({ setupRequired: false });
    expect(code(await post("/setup/restore/uploads").expect(409))).toBe("SETUP_COMPLETED");
    expect(await prisma.auditEvent.count({ where: { action: "backup.restore" } })).toBe(1);
    // the dump held the run that made it, still RUNNING; the restore ends it
    expect(await prisma.backupRun.count({ where: { status: "RUNNING" } })).toBe(0);
  });

  withPg("refuses a backup made under another AUDIT_HMAC_KEY or by a newer version, before changing anything", async () => {
    const destinationId = await destination();
    const job = (await as(owner).write("post", "/backups/jobs").send({ name: "Nightly", cron: "0 2 * * *", timeZone: "UTC", destinationId, fileName: "pm" }).expect(201)).body;
    const service = app.get(BackupService);
    const dest = await prisma.backupDestination.findUniqueOrThrow({ where: { id: destinationId } });
    async function backupFile(): Promise<string> {
      const run = await service.runJob(job.id, "MANUAL");
      expect(run.status).toBe("SUCCESS");
      const path = join(mkdtempSync(join(tmpdir(), "pm-refuse-")), "b.dump");
      const parts: Buffer[] = [];
      for await (const c of await service.storageFor(dest).get(run.remoteId!)) parts.push(c as Buffer);
      writeFileSync(path, Buffer.concat(parts));
      return path;
    }

    await prisma.instanceSettings.update({ where: { id: 1 }, data: { keyCheck: "0".repeat(64) } });
    const otherKey = await backupFile();
    await service.ensureKeyCheck(); // no change: the stored one stays, as on a server started with the wrong key
    await prisma.instanceSettings.update({ where: { id: 1 }, data: { keyCheck: service.keyCheck() } });
    await prisma.$executeRawUnsafe(`INSERT INTO "_prisma_migrations" (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES ('${randomUUID()}', 'x', '29990101000000_future', now(), now(), 1)`);
    const newer = await backupFile();
    await prisma.$executeRawUnsafe(`DELETE FROM "_prisma_migrations" WHERE migration_name = '29990101000000_future'`);

    const users = await prisma.user.count();
    await expect(service.restoreFile(otherKey, undefined, {})).rejects.toMatchObject({ code: "KEY_MISMATCH" });
    await expect(service.restoreFile(newer, undefined, {})).rejects.toMatchObject({ code: "SCHEMA_NEWER" });
    writeFileSync(join(tmpdir(), "pm-not-a-backup"), "hello");
    await expect(service.restoreFile(join(tmpdir(), "pm-not-a-backup"), undefined, {})).rejects.toMatchObject({ code: "NOT_A_BACKUP" });
    expect(await prisma.user.count()).toBe(users);
    expect(readFileSync(otherKey).length).toBeGreaterThan(0);

    // a dump that breaks off in its data passes the checks; loading it must change nothing, not even what came after it
    const whole = readFileSync(otherKey);
    const cut = join(tmpdir(), "pm-cut.dump");
    for (let n = 16; ; n *= 2) {
      writeFileSync(cut, whole.subarray(0, whole.length - n));
      if (await verify(cut).then(() => true, () => false)) break;
    }
    const marker = await prisma.user.create({ data: { email: "after-the-backup@example.com", status: "ACTIVE", authHash: "x" } });
    await expect(restore(app.get<AppConfig>(APP_CONFIG).DATABASE_URL, cut)).rejects.toThrow(/pg_restore failed/);
    expect(await prisma.user.findUnique({ where: { id: marker.id } })).not.toBeNull();
  });

  withCli("restores over a server in use from the command line, after a safety backup it keeps in the history", async () => {
    const destinationId = await destination();
    const job = (await as(owner).write("post", "/backups/jobs").send({ name: "Nightly", cron: "0 2 * * *", timeZone: "UTC", destinationId, fileName: "pm" }).expect(201)).body;
    const run = await app.get(BackupService).runJob(job.id, "MANUAL", owner.userId);
    expect(run.status).toBe("SUCCESS");
    await member("after-the-backup@example.com");

    expect((await cli("--run", run.id)).out).toMatch(/replaces every account/); // nothing happens without the explicit flag
    const redis = app.get(RedisService).client;
    await redis.set("backup:heartbeat", "1", "EX", 30);
    const refused = await cli("--run", run.id, "--yes-overwrite-everything");
    expect(refused).toMatchObject({ code: 1, out: expect.stringMatching(/API is running/) });
    await redis.del("backup:heartbeat");

    const done = await cli("--run", run.id, "--yes-overwrite-everything");
    expect(done.out).toMatch(/Safety backup: pre-restore-\d{8}-\d{6}Z-[a-z2-7]{8}\.dump/);
    expect(done).toMatchObject({ code: 0, out: expect.stringMatching(/Restored 1 people/) });
    await prisma.$disconnect();
    await prisma.$connect();
    expect(await prisma.user.findUnique({ where: { email: "after-the-backup@example.com" } })).toBeNull();
    const safety = await prisma.backupRun.findFirstOrThrow({ where: { trigger: "PRE_RESTORE" } });
    expect(safety).toMatchObject({ status: "SUCCESS", destinationId });
    expect(await prisma.session.count()).toBe(0); // everyone signs in again
  });
});
