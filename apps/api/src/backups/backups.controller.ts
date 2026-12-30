import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { BadGatewayException, BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Inject, Logger, NotFoundException, Param, Patch, Post, Query, Req, Res, UseGuards } from "@nestjs/common";
import {
  backupDestinationCreateSchema,
  backupDestinationUpdateSchema,
  backupJobCreateSchema,
  backupJobUpdateSchema,
  backupKeyCreateSchema,
  backupOfflineSchema,
  backupRetentionCreateSchema,
  backupRetentionPreviewSchema,
  backupRetentionUpdateSchema,
  backupRunsQuerySchema,
  destinationConfigSchemas,
  destinationSecretsSchemas,
  idSchema,
  type BackupDestinationCreate,
  type BackupDestinationUpdate,
  type BackupJobCreate,
  type BackupJobUpdate,
  type BackupKeyCreate,
  type BackupOfflineRequest,
  type BackupRetentionCreate,
  type BackupRetentionPreview,
  type BackupRetentionUpdate,
  type BackupRunsQuery,
  type OneDriveConfig,
  type S3Config,
} from "@pm/validation";
import { Prisma, type BackupDestination, type BackupJob, type BackupRetention, type BackupRun } from "@prisma/client";
import type { Request, Response } from "express";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { APP_CONFIG, appUrl, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { BackupScheduler } from "./backup-scheduler";
import { BackupService, keyFingerprint, type OfflineBackup } from "./backup.service";
import { authorizeUrl, exchange, provider, redirectUri, type OAuthSecrets } from "./oauth";
import { nextRun, nextRuns, scheduleProblem } from "./schedule";

const PAGE = 25;
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const invalid = (message: string, field?: string) => new BadRequestException({ code: "VALIDATION_FAILED", message, ...(field ? { field } : {}) });
const nameTaken = () => new ConflictException({ code: "NAME_TAKEN", message: "That name is already used" });
const iso = (d: Date | null) => d?.toISOString() ?? null;
const short = (e: unknown) => (e instanceof Error ? e.message : "unknown error").slice(0, 300);
const OAUTH_STATE_SECONDS = 600;
const oauthStateKey = (state: string) => `backup:oauth:${state}`;

/** Checks a destination's config or secrets against its kind's schema (the update body takes any kind's). */
function parseFor<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } } }, value: unknown, field: string): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const issue = r.error.issues[0]!;
  const path = [field, ...issue.path].join(".");
  throw invalid(`${path}: ${issue.message}`, path);
}

async function unique<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw nameTaken();
    throw e;
  }
}

const destinationView = (d: BackupDestination & { _count?: { jobs: number } }) => ({
  id: d.id,
  name: d.name,
  kind: d.kind,
  config: d.config,
  hasSecrets: !!d.secretsCt,
  status: d.status,
  lastCheckedAt: iso(d.lastCheckedAt),
  lastError: d.lastError,
  usedBy: d._count?.jobs ?? 0,
  createdAt: d.createdAt.toISOString(),
});

const jobView = (j: BackupJob & { destination: { name: string } }) => {
  let upcoming: string[] = [];
  try {
    upcoming = j.enabled ? nextRuns(j.cron, j.timeZone, 3).map((d) => d.toISOString()) : [];
  } catch {
    // a schedule the parser no longer accepts shows no upcoming runs
  }
  return {
    id: j.id,
    name: j.name,
    cron: j.cron,
    timeZone: j.timeZone,
    destinationId: j.destinationId,
    destinationName: j.destination.name,
    fileName: j.fileName,
    suffix: j.suffix,
    encrypt: j.encrypt,
    keyIds: j.keyIds,
    enabled: j.enabled,
    timeoutMinutes: j.timeoutMinutes,
    notifyOnFailure: j.notifyOnFailure,
    nextRunAt: iso(j.nextRunAt),
    lastRunAt: iso(j.lastRunAt),
    lastStatus: j.lastStatus,
    upcoming,
  };
};

const retentionView = (r: BackupRetention & { job: { name: string } }) => ({
  id: r.id,
  name: r.name,
  jobId: r.jobId,
  jobName: r.job.name,
  keepLast: r.keepLast,
  keepDays: r.keepDays,
  keepDaily: r.keepDaily,
  keepWeekly: r.keepWeekly,
  keepMonthly: r.keepMonthly,
  minKeep: r.minKeep,
  cron: r.cron,
  enabled: r.enabled,
  nextRunAt: iso(r.nextRunAt),
  lastRunAt: iso(r.lastRunAt),
  lastResult: r.lastResult,
});

const runView = (r: BackupRun & { job?: { name: string } | null; destination?: { name: string } | null }) => ({
  id: r.id,
  jobId: r.jobId,
  jobName: r.job?.name ?? null,
  destinationName: r.destination?.name ?? null,
  trigger: r.trigger,
  status: r.status,
  startedAt: r.startedAt.toISOString(),
  finishedAt: iso(r.finishedAt),
  fileName: r.fileName,
  sizeBytes: r.sizeBytes === null ? null : Number(r.sizeBytes),
  sha256: r.sha256,
  encrypted: r.encrypted,
  keyFingerprints: r.keyFingerprints,
  schemaVersion: r.schemaVersion,
  error: r.error,
  deletedAt: iso(r.deletedAt),
  deletedBy: r.deletedBy,
});

/**
 * Database backups (ADR-019). Seeing takes `backup.read`; changing jobs, retention, destinations and keys takes
 * `backup.manage`; running takes `backup.run`; taking a file away takes `backup.download`. The last three need a
 * recent password re-entry. Destination credentials go in and never come out.
 */
@Controller("backups")
@UseGuards(SessionGuard)
export class BackupsController {
  private readonly logger = new Logger(BackupsController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly backups: BackupService,
    private readonly scheduler: BackupScheduler,
    private readonly redis: RedisService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private read(req: AuthedRequest) {
    return this.access.requireOrg(req.session.userId, "backup.read");
  }
  private manage(req: AuthedRequest) {
    return this.access.requireOrg(req.session.userId, "backup.manage", req.session.stepUpAt);
  }
  private takeAway(req: AuthedRequest) {
    return this.access.requireOrg(req.session.userId, "backup.download", req.session.stepUpAt);
  }
  private log(req: AuthedRequest, action: string, resource: string, detail?: Prisma.InputJsonValue) {
    return this.audit.append({ actorId: req.session.userId, action, resource, outcome: "success", ip: req.ip, detail });
  }

  // ---- Destinations ----

  /** Plain http only to this machine, or anywhere outside production (a MinIO next to a developer's app). */
  private checkEndpoint(config: S3Config): void {
    if (!config.endpoint || config.endpoint.startsWith("https://") || this.config.NODE_ENV !== "production") return;
    const host = new URL(config.endpoint).hostname;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) throw invalid("Use an https address for the storage service", "config.endpoint");
  }

  @Get("destinations")
  async destinations(@Req() req: AuthedRequest) {
    await this.read(req);
    const rows = await this.prisma.backupDestination.findMany({ orderBy: { name: "asc" }, include: { _count: { select: { jobs: true } } } });
    // the redirect URI the server sends to Google and Microsoft: the app registration must list exactly this one
    return { destinations: rows.map(destinationView), callbackUrl: redirectUri(appUrl(this.config)) };
  }

  /**
   * S3 is saved only when a test file can be written, read back and deleted. Google Drive and OneDrive are saved as
   * "Needs sign-in": Connect signs in to the account, and the test runs when the provider sends the browser back.
   */
  @Post("destinations")
  @HttpCode(201)
  async createDestination(@Body(new ZodPipe(backupDestinationCreateSchema)) body: BackupDestinationCreate, @Req() req: AuthedRequest) {
    await this.manage(req);
    const id = randomUUID();
    const draft = { id, kind: body.kind, config: body.config, secretsCt: this.backups.sealSecrets(id, body.secrets) };
    if (body.kind === "S3") {
      this.checkEndpoint(body.config);
      try {
        await this.backups.storageFor(draft).test();
      } catch (e) {
        throw invalid(`The storage could not be used: ${short(e)}`);
      }
    }
    const ready = body.kind === "S3";
    const d = await unique(() =>
      this.prisma.backupDestination.create({ data: { ...draft, name: body.name, status: ready ? "READY" : "NEEDS_AUTH", lastCheckedAt: ready ? new Date() : null, createdById: req.session.userId } }),
    );
    await this.log(req, "backup.destination.create", `backup-destination:${id}`, { name: d.name, kind: d.kind, ...(body.kind === "S3" ? { bucket: body.config.bucket } : {}) });
    return destinationView(d);
  }

  @Patch("destinations/:id")
  async updateDestination(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(backupDestinationUpdateSchema)) body: BackupDestinationUpdate, @Req() req: AuthedRequest) {
    await this.manage(req);
    const d = await this.prisma.backupDestination.findUnique({ where: { id } });
    if (!d) throw notFound();
    const config = body.config && parseFor<object>(destinationConfigSchemas[d.kind], body.config, "config");
    const secrets = body.secrets && parseFor<object>(destinationSecretsSchemas[d.kind], body.secrets, "secrets");
    if (d.kind === "S3" && config) {
      const next = config as S3Config;
      this.checkEndpoint(next);
      const was = d.config as { endpoint?: string; bucket?: string };
      if (next.bucket !== was.bucket || (next.endpoint ?? "") !== (was.endpoint ?? "")) {
        // the history records object names only: in another bucket, retention and download would miss every file
        // a run still uploading lands in the old bucket, then records SUCCESS here
        if (await this.prisma.backupRun.count({ where: { destinationId: id, status: { in: ["SUCCESS", "RUNNING"] }, deletedAt: null } })) {
          throw new ConflictException({ code: "IN_USE", message: "Backups are stored in this bucket: add a new destination for another bucket" });
        }
      }
    }
    // another app registration cannot use the old refresh token: the destination needs Connect again
    const relink = d.kind !== "S3" && !!secrets;
    const secretsCt = secrets ? this.backups.sealSecrets(id, secrets as OAuthSecrets) : undefined;
    // tested before it is saved, like a new destination: settings that do not work never replace ones that do
    const tested = !relink && !!(config || secrets) && d.status !== "NEEDS_AUTH";
    if (tested) {
      try {
        await this.backups.storageFor({ id, kind: d.kind, config: (config as Prisma.JsonObject | undefined) ?? d.config, secretsCt: secretsCt ?? d.secretsCt }).test();
      } catch (e) {
        throw invalid(`The storage could not be used: ${short(e)}`);
      }
    }
    const updated = await unique(() =>
      this.prisma.backupDestination.update({
        where: { id },
        data: {
          name: body.name,
          config: config as Prisma.InputJsonObject | undefined,
          secretsCt,
          ...(relink ? { status: "NEEDS_AUTH" as const, lastError: null } : tested ? { status: "READY" as const, lastError: null, lastCheckedAt: new Date() } : {}),
        },
      }),
    );
    await this.log(req, "backup.destination.update", `backup-destination:${id}`, { name: updated.name, secretsChanged: !!secrets });
    return destinationView(await this.prisma.backupDestination.findUniqueOrThrow({ where: { id } }));
  }

  /**
   * Starts signing in to Google Drive or OneDrive: answers the provider's sign-in address. The state that comes back to
   * the callback is single-use, expires in 10 minutes, and carries the PKCE verifier.
   */
  @Post("destinations/:id/connect")
  @HttpCode(200)
  async connect(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<{ url: string }> {
    await this.manage(req);
    const d = await this.prisma.backupDestination.findUnique({ where: { id } });
    if (!d) throw notFound();
    if (d.kind === "S3") throw invalid("Only Google Drive and OneDrive destinations sign in");
    const { clientId } = this.backups.openSecrets<OAuthSecrets>(d);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    await this.redis.client.set(oauthStateKey(state), JSON.stringify({ destinationId: id, userId: req.session.userId, verifier }), "EX", OAUTH_STATE_SECONDS);
    return { url: authorizeUrl(provider(d.kind, (d.config as OneDriveConfig).tenant), clientId, redirectUri(appUrl(this.config)), state, verifier) };
  }

  @Post("destinations/:id/test")
  async testDestination(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    await this.manage(req);
    const d = await this.prisma.backupDestination.findUnique({ where: { id } });
    if (!d) throw notFound();
    const error = await this.backups.check(d);
    await this.log(req, "backup.destination.test", `backup-destination:${id}`, { ok: !error, error });
    return { ok: !error, error };
  }

  /** Refused while a job uploads there. Files already there stay; their history rows keep their names. */
  @Delete("destinations/:id")
  @HttpCode(204)
  async deleteDestination(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    await this.manage(req);
    const d = await this.prisma.backupDestination.findUnique({ where: { id }, include: { _count: { select: { jobs: true } } } });
    if (!d) throw notFound();
    if (d._count.jobs > 0) throw new ConflictException({ code: "IN_USE", message: "A backup job uses this destination. Change or delete the job first." });
    await this.prisma.backupDestination.delete({ where: { id } }).catch((e) => {
      // a job created since the count above
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003") throw new ConflictException({ code: "IN_USE", message: "A backup job uses this destination. Change or delete the job first." });
      throw e;
    });
    await this.log(req, "backup.destination.delete", `backup-destination:${id}`, { name: d.name });
  }

  // ---- Encryption keys ----

  @Get("keys")
  async keys(@Req() req: AuthedRequest) {
    await this.read(req);
    const [keys, jobs] = await Promise.all([this.prisma.backupKey.findMany({ orderBy: { createdAt: "asc" } }), this.prisma.backupJob.findMany({ where: { encrypt: true }, select: { keyIds: true } })]);
    return {
      keys: keys.map((k) => ({
        id: k.id,
        name: k.name,
        recipient: k.recipient,
        fingerprint: k.fingerprint,
        usedBy: jobs.filter((j) => j.keyIds.includes(k.id)).length,
        createdAt: k.createdAt.toISOString(),
        retiredAt: iso(k.retiredAt),
      })),
    };
  }

  /** Only the public key. Made in the browser (the private key is shown once there) or pasted from `age-keygen`. */
  @Post("keys")
  @HttpCode(201)
  async createKey(@Body(new ZodPipe(backupKeyCreateSchema)) body: BackupKeyCreate, @Req() req: AuthedRequest) {
    await this.manage(req);
    const fp = keyFingerprint(body.recipient);
    if (!fp) throw invalid("That is not a valid age public key", "recipient");
    const k = await unique(() => this.prisma.backupKey.create({ data: { name: body.name, recipient: body.recipient, fingerprint: fp, createdById: req.session.userId } }));
    await this.log(req, "backup.key.create", `backup-key:${k.id}`, { name: k.name, fingerprint: fp });
    return { id: k.id, name: k.name, recipient: k.recipient, fingerprint: fp };
  }

  /** New backups stop using it. Files already made with it still need its private key. */
  @Post("keys/:id/retire")
  @HttpCode(204)
  async retireKey(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    await this.manage(req);
    const k = await this.prisma.backupKey.findUnique({ where: { id } });
    if (!k) throw notFound();
    if (k.retiredAt) return;
    await this.prisma.backupKey.update({ where: { id }, data: { retiredAt: new Date() } });
    await this.log(req, "backup.key.retire", `backup-key:${id}`, { name: k.name, fingerprint: k.fingerprint });
  }

  /**
   * Refused while a job encrypts to it. History rows keep the fingerprints of the keys each file was made for, so
   * files already made with it can still be matched to its private key.
   */
  @Delete("keys/:id")
  @HttpCode(204)
  async deleteKey(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    await this.manage(req);
    const k = await this.prisma.backupKey.findUnique({ where: { id } });
    if (!k) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      const jobs = await tx.backupJob.findMany({ where: { keyIds: { has: id } }, select: { id: true, encrypt: true, keyIds: true } });
      if (jobs.some((j) => j.encrypt)) throw new ConflictException({ code: "IN_USE", message: "A backup job encrypts to this key. Change or delete the job first." });
      // a job with encryption off may still remember the key from before: forget it there too
      for (const j of jobs) await tx.backupJob.update({ where: { id: j.id }, data: { keyIds: j.keyIds.filter((x) => x !== id) } });
      await tx.backupKey.delete({ where: { id } });
    });
    await this.log(req, "backup.key.delete", `backup-key:${id}`, { name: k.name, fingerprint: k.fingerprint });
  }

  // ---- Jobs ----

  private async checkJob(j: { id?: string; cron: string; timeZone: string; destinationId: string; fileName: string; encrypt: boolean; keyIds: string[] }): Promise<void> {
    const problem = scheduleProblem(j.cron, j.timeZone);
    if (problem) throw invalid(problem, problem.includes("zone") ? "timeZone" : "cron");
    if (!(await this.prisma.backupDestination.findUnique({ where: { id: j.destinationId }, select: { id: true } }))) throw invalid("Choose a destination", "destinationId");
    // two jobs starting in the same second would write the same object, and one job's retention would delete the other's file
    if (await this.prisma.backupJob.findFirst({ where: { destinationId: j.destinationId, fileName: j.fileName, id: j.id ? { not: j.id } : undefined }, select: { id: true } })) {
      throw invalid("Another job already uses this file name at this destination", "fileName");
    }
    if (j.encrypt) {
      // an update can turn encryption on for a job that has no keys yet: create's schema refuses that, update's cannot see it
      const active = await this.prisma.backupKey.count({ where: { id: { in: j.keyIds }, retiredAt: null } });
      if (j.keyIds.length === 0 || active !== new Set(j.keyIds).size) throw invalid("Choose active encryption keys", "keyIds");
    }
  }

  @Get("jobs")
  async jobs(@Req() req: AuthedRequest) {
    await this.read(req);
    const rows = await this.prisma.backupJob.findMany({ orderBy: { name: "asc" }, include: { destination: { select: { name: true } } } });
    return { jobs: rows.map(jobView) };
  }

  @Post("jobs")
  @HttpCode(201)
  async createJob(@Body(new ZodPipe(backupJobCreateSchema)) body: BackupJobCreate, @Req() req: AuthedRequest) {
    await this.manage(req);
    await this.checkJob(body);
    const job = await unique(() =>
      this.prisma.backupJob.create({
        data: { ...body, keyIds: body.encrypt ? [...new Set(body.keyIds)] : [], nextRunAt: nextRun(body.cron, body.timeZone), createdById: req.session.userId },
        include: { destination: { select: { name: true } } },
      }),
    );
    await this.log(req, "backup.job.create", `backup-job:${job.id}`, { name: job.name, cron: job.cron, timeZone: job.timeZone, destinationId: job.destinationId, encrypt: job.encrypt });
    return jobView(job);
  }

  @Patch("jobs/:id")
  async updateJob(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(backupJobUpdateSchema)) body: BackupJobUpdate, @Req() req: AuthedRequest) {
    await this.manage(req);
    const job = await this.prisma.backupJob.findUnique({ where: { id } });
    if (!job) throw notFound();
    const merged = { ...job, ...body };
    await this.checkJob(merged);
    const updated = await unique(() =>
      this.prisma.backupJob.update({
        where: { id },
        data: { ...body, keyIds: merged.encrypt ? [...new Set(merged.keyIds)] : [], nextRunAt: merged.enabled ? nextRun(merged.cron, merged.timeZone) : null },
        include: { destination: { select: { name: true } } },
      }),
    );
    await this.log(req, "backup.job.update", `backup-job:${id}`, { name: updated.name, changed: Object.keys(body) });
    return jobView(updated);
  }

  @Post("jobs/:id/pause")
  async pauseJob(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    return this.setJobEnabled(id, false, req);
  }

  @Post("jobs/:id/resume")
  async resumeJob(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    return this.setJobEnabled(id, true, req);
  }

  private async setJobEnabled(id: string, enabled: boolean, req: AuthedRequest) {
    await this.manage(req);
    const job = await this.prisma.backupJob.findUnique({ where: { id } });
    if (!job) throw notFound();
    const updated = await this.prisma.backupJob.update({
      where: { id },
      data: { enabled, nextRunAt: enabled ? nextRun(job.cron, job.timeZone) : null },
      include: { destination: { select: { name: true } } },
    });
    await this.log(req, enabled ? "backup.job.resume" : "backup.job.pause", `backup-job:${id}`, { name: job.name });
    return jobView(updated);
  }

  /** Its retention policies go with it. Files it made stay at the destination and in the history. */
  @Delete("jobs/:id")
  @HttpCode(204)
  async deleteJob(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    await this.manage(req);
    const job = await this.prisma.backupJob.findUnique({ where: { id } });
    if (!job) throw notFound();
    await this.prisma.backupJob.delete({ where: { id } });
    await this.log(req, "backup.job.delete", `backup-job:${id}`, { name: job.name });
  }

  /** Starts the job now (paused or not). The run shows in the history; it takes as long as a dump and an upload take. */
  @Post("jobs/:id/run")
  @HttpCode(202)
  async runJob(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "backup.run", req.session.stepUpAt);
    const job = await this.prisma.backupJob.findUnique({ where: { id } });
    if (!job) throw notFound();
    const release = await this.scheduler.claim(`job:${id}`, (job.timeoutMinutes + 5) * 60_000);
    if (!release) throw new ConflictException({ code: "ALREADY_RUNNING", message: "This job is running now" });
    await this.log(req, "backup.job.run", `backup-job:${id}`, { name: job.name }).catch(async (e) => {
      await release();
      throw e;
    });
    void this.backups
      .runJob(id, "MANUAL", req.session.userId)
      .catch((e) => this.logger.warn(`backup job ${id}: ${short(e)}`))
      .finally(release);
    return { started: true };
  }

  // ---- Retention ----

  private async checkRetentionCron(cron: string, jobId: string): Promise<void> {
    const job = await this.prisma.backupJob.findUnique({ where: { id: jobId }, select: { timeZone: true } });
    if (!job) throw invalid("Choose a job", "jobId");
    const problem = scheduleProblem(cron, job.timeZone);
    if (problem) throw invalid(problem, "cron");
  }

  @Get("retention")
  async retention(@Req() req: AuthedRequest) {
    await this.read(req);
    const rows = await this.prisma.backupRetention.findMany({ orderBy: { name: "asc" }, include: { job: { select: { name: true } } } });
    return { policies: rows.map(retentionView) };
  }

  @Post("retention/preview")
  @HttpCode(200)
  async previewRetention(@Body(new ZodPipe(backupRetentionPreviewSchema)) body: BackupRetentionPreview, @Req() req: AuthedRequest) {
    await this.read(req);
    const { keep, remove, skipped } = await this.backups.preview(body.jobId, body);
    return { keep: keep.map(runView), remove: remove.map(runView), skipped };
  }

  @Post("retention")
  @HttpCode(201)
  async createRetention(@Body(new ZodPipe(backupRetentionCreateSchema)) body: BackupRetentionCreate, @Req() req: AuthedRequest) {
    await this.manage(req);
    await this.checkRetentionCron(body.cron, body.jobId);
    const job = await this.prisma.backupJob.findUniqueOrThrow({ where: { id: body.jobId }, select: { timeZone: true } });
    const p = await unique(() =>
      this.prisma.backupRetention.create({ data: { ...body, nextRunAt: nextRun(body.cron, job.timeZone), createdById: req.session.userId }, include: { job: { select: { name: true } } } }),
    );
    await this.log(req, "backup.retention.create", `backup-retention:${p.id}`, { name: p.name, jobId: p.jobId });
    return retentionView(p);
  }

  @Patch("retention/:id")
  async updateRetention(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(backupRetentionUpdateSchema)) body: BackupRetentionUpdate, @Req() req: AuthedRequest) {
    await this.manage(req);
    const p = await this.prisma.backupRetention.findUnique({ where: { id }, include: { job: { select: { timeZone: true } } } });
    if (!p) throw notFound();
    const merged = { ...p, ...body };
    if (!(merged.keepLast || merged.keepDays || merged.keepDaily || merged.keepWeekly || merged.keepMonthly)) throw invalid("Set at least one rule", "keepLast");
    await this.checkRetentionCron(merged.cron, p.jobId);
    const updated = await unique(() =>
      this.prisma.backupRetention.update({ where: { id }, data: { ...body, nextRunAt: merged.enabled ? nextRun(merged.cron, p.job.timeZone) : null }, include: { job: { select: { name: true } } } }),
    );
    await this.log(req, "backup.retention.update", `backup-retention:${id}`, { name: updated.name, changed: Object.keys(body) });
    return retentionView(updated);
  }

  @Post("retention/:id/pause")
  async pauseRetention(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    return this.setRetentionEnabled(id, false, req);
  }

  @Post("retention/:id/resume")
  async resumeRetention(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    return this.setRetentionEnabled(id, true, req);
  }

  private async setRetentionEnabled(id: string, enabled: boolean, req: AuthedRequest) {
    await this.manage(req);
    const p = await this.prisma.backupRetention.findUnique({ where: { id }, include: { job: { select: { timeZone: true } } } });
    if (!p) throw notFound();
    const updated = await this.prisma.backupRetention.update({
      where: { id },
      data: { enabled, nextRunAt: enabled ? nextRun(p.cron, p.job.timeZone) : null },
      include: { job: { select: { name: true } } },
    });
    await this.log(req, enabled ? "backup.retention.resume" : "backup.retention.pause", `backup-retention:${id}`, { name: p.name });
    return retentionView(updated);
  }

  @Delete("retention/:id")
  @HttpCode(204)
  async deleteRetention(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    await this.manage(req);
    const p = await this.prisma.backupRetention.findUnique({ where: { id } });
    if (!p) throw notFound();
    await this.prisma.backupRetention.delete({ where: { id } });
    await this.log(req, "backup.retention.delete", `backup-retention:${id}`, { name: p.name });
  }

  /** Applies the policy now and answers what it did. */
  @Post("retention/:id/run")
  @HttpCode(200)
  async runRetention(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    await this.manage(req);
    if (!(await this.prisma.backupRetention.findUnique({ where: { id }, select: { id: true } }))) throw notFound();
    const release = await this.scheduler.claim(`retention:${id}`, 30 * 60_000);
    if (!release) throw new ConflictException({ code: "ALREADY_RUNNING", message: "This policy is running now" });
    try {
      return await this.backups.runRetention(id, req.session.userId);
    } finally {
      await release();
    }
  }

  // ---- Offline backup ----

  /** The person's own offline backup, or not found. */
  private async ownOffline(id: string, req: AuthedRequest): Promise<OfflineBackup> {
    const o = await this.backups.offlineState(id);
    if (!o || o.userId !== req.session.userId) throw notFound();
    return o;
  }

  /**
   * Starts a backup to download in the browser: not a job, not uploaded anywhere. One at a time on the server.
   * Taking the whole database away is `backup.download`, with step-up.
   */
  @Post("offline")
  @HttpCode(202)
  async startOffline(@Body(new ZodPipe(backupOfflineSchema)) body: BackupOfflineRequest, @Req() req: AuthedRequest): Promise<{ id: string }> {
    await this.takeAway(req);
    const ids = body.encrypt ? [...new Set(body.keyIds)] : [];
    const keys = ids.length ? await this.prisma.backupKey.findMany({ where: { id: { in: ids }, retiredAt: null } }) : [];
    if (keys.length !== ids.length) throw invalid("Choose active encryption keys", "keyIds");
    const release = await this.scheduler.claim("offline", 65 * 60_000);
    if (!release) throw new ConflictException({ code: "ALREADY_RUNNING", message: "An offline backup is being made now. Try again when it is done." });
    const id = randomUUID();
    await this.log(req, "backup.offline.create", `backup-offline:${id}`, { encrypted: keys.length > 0, keyFingerprints: keys.map((k) => k.fingerprint) }).catch(async (e) => {
      await release();
      throw e;
    });
    void this.backups
      .makeOffline(id, req.session.userId, keys)
      .catch((e) => this.logger.warn(`offline backup ${id}: ${short(e)}`))
      .finally(release);
    return { id };
  }

  /** How far it is. Asked every few seconds, so seeing (not step-up) is enough; the file needs the download permission. */
  @Get("offline/:id")
  async offline(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    await this.read(req);
    return { ...(await this.ownOffline(id, req)), userId: undefined };
  }

  @Get("offline/:id/download")
  async downloadOffline(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest, @Res() res: Response): Promise<void> {
    await this.takeAway(req);
    const o = await this.ownOffline(id, req);
    const file = this.backups.offlinePath(o);
    if (o.status !== "READY" || !(await stat(file).then(() => true, () => false))) {
      throw new NotFoundException({ code: "NOT_FOUND", message: "This backup is not ready, or it expired. Make a new one." });
    }
    await this.log(req, "backup.offline.download", `backup-offline:${id}`, { fileName: o.fileName, size: o.size, sha256: o.sha256 });
    res.set({
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${o.fileName}"`,
      "Content-Length": String(o.size),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    await pipeline(createReadStream(file), res).catch((e) => {
      this.logger.warn(`offline backup download ${id}: ${short(e)}`);
      res.destroy();
    });
  }

  // ---- History ----

  @Get("runs")
  async runs(@Query(new ZodPipe(backupRunsQuerySchema)) q: BackupRunsQuery, @Req() req: AuthedRequest) {
    await this.read(req);
    const where = q.jobId ? { jobId: q.jobId } : {};
    const [total, rows] = await Promise.all([
      this.prisma.backupRun.count({ where }),
      this.prisma.backupRun.findMany({ where, orderBy: { startedAt: "desc" }, skip: (q.page - 1) * PAGE, take: PAGE, include: { job: { select: { name: true } }, destination: { select: { name: true } } } }),
    ]);
    return { runs: rows.map(runView), total, page: q.page, pageSize: PAGE };
  }

  /** The file as it is at the destination (still encrypted when it was). For a restore on a new server, or to keep offline. */
  @Get("runs/:id/download")
  async download(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest, @Res() res: Response): Promise<void> {
    await this.access.requireOrg(req.session.userId, "backup.download", req.session.stepUpAt);
    const run = await this.prisma.backupRun.findUnique({ where: { id }, include: { destination: true } });
    if (!run || run.status !== "SUCCESS" || run.deletedAt || !run.remoteId || !run.fileName) throw notFound();
    if (!run.destination) throw new ConflictException({ code: "DESTINATION_GONE", message: "The destination of this backup was deleted" });
    const body = await this.backups
      .storageFor(run.destination)
      .get(run.remoteId)
      .catch((e: unknown) => {
        this.logger.warn(`backup download ${id}: ${short(e)}`);
        const gone = e instanceof Error && (e.name === "NoSuchKey" || e.name === "NotFound" || /\b404\b/.test(e.message));
        if (gone) throw new NotFoundException({ code: "FILE_GONE", message: "The file is no longer at the destination" });
        throw new BadGatewayException({ code: "STORAGE_ERROR", message: "The destination could not be read. Test it under Destinations." });
      });
    await this.log(req, "backup.file.download", `backup-run:${id}`, { fileName: run.fileName });
    res.set({
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${run.fileName}"`,
      ...(run.sizeBytes !== null ? { "Content-Length": String(run.sizeBytes) } : {}),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    // a storage error or the client leaving mid-file ends this response only, never the process
    await pipeline(body, res).catch((e) => {
      this.logger.warn(`backup download ${id}: ${short(e)}`);
      res.destroy();
    });
  }
}

/**
 * Where Google or Microsoft sends the browser back after Connect. It has no session guard: the provider's redirect may
 * arrive without the session cookie, so the single-use state, made by someone holding `backup.manage`, authorizes it.
 * It always answers by sending the browser back to the Backups page.
 */
@Controller("backups/oauth")
export class BackupOAuthController {
  private readonly logger = new Logger(BackupOAuthController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly backups: BackupService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get("callback")
  async callback(@Query() q: Record<string, unknown>, @Req() req: Request, @Res() res: Response): Promise<void> {
    const back = (params: Record<string, string>) => res.redirect(302, `${appUrl(this.config)}/backups?${new URLSearchParams({ section: "destinations", ...params })}`);
    try {
      await this.finishConnect(q, req, back);
    } catch (e) {
      this.logger.warn(`backup destination connect: ${short(e)}`);
      back({ connectError: "Something went wrong. Use Connect again." });
    }
  }

  private async finishConnect(q: Record<string, unknown>, req: Request, back: (params: Record<string, string>) => void): Promise<void> {
    const raw = typeof q.state === "string" && q.state.length <= 100 ? await this.redis.client.getdel(oauthStateKey(q.state)) : null;
    if (!raw) return back({ connectError: "This sign-in expired or was already used. Use Connect again." });
    const state = JSON.parse(raw) as { destinationId: string; userId: string; verifier: string };
    const d = await this.prisma.backupDestination.findUnique({ where: { id: state.destinationId } });
    if (!d || d.kind === "S3") return back({ connectError: "The destination was deleted." });
    const p = provider(d.kind, (d.config as OneDriveConfig).tenant);
    let error: string | null;
    if (typeof q.code !== "string") {
      error = `${p.label} did not give access${typeof q.error === "string" ? ` (${q.error.slice(0, 60)})` : ""}.`;
    } else {
      try {
        const secrets = this.backups.openSecrets<OAuthSecrets>(d);
        const tokens = await exchange(p, secrets, q.code, redirectUri(appUrl(this.config)), state.verifier);
        // the destination's credentials changed during the sign-in (an edit, or a run renewing its token): this sign-in was not kept
        if (!(await this.backups.saveRefreshToken(d, secrets, tokens.refresh_token))) throw new Error("The destination changed during the sign-in. Use Connect again.");
        error = await this.backups.check(await this.prisma.backupDestination.findUniqueOrThrow({ where: { id: d.id } }));
      } catch (e) {
        error = short(e);
        this.logger.warn(`backup destination ${d.id} connect: ${error}`);
      }
    }
    await this.audit
      .append({ actorId: state.userId, action: "backup.destination.connect", resource: `backup-destination:${d.id}`, outcome: error ? "failure" : "success", ip: req.ip, detail: { name: d.name, kind: d.kind, error } })
      .catch((e) => this.logger.warn(`audit backup.destination.connect: ${short(e)}`));
    return error ? back({ connectError: error }) : back({ connected: d.name });
  }
}
