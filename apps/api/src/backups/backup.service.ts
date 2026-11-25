import { createHash, createHmac, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inject, Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { backupFileName, type BackupSuffix, type GDriveConfig, type OneDriveConfig, type S3Config, type S3Secrets } from "@pm/validation";
import type { BackupDestination, BackupKey, BackupRun, BackupTrigger, Prisma } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { base32, openSecret, sealSecret } from "../auth/totp";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { notify } from "../notifications/notifications";
import { decryptFile, encryptFile, fingerprint, parseRecipient } from "./age";
import { GoogleDriveStorage, OneDriveStorage, type DriveHooks } from "./drives";
import { NeedsAuthError, type OAuthSecrets } from "./oauth";
import { codeMigrations, dump, inspect, migrateDeploy, restore, verify } from "./pg";
import { selectForDeletion, type RetentionRules } from "./retention-rules";
import { S3Storage, type BackupStorage } from "./storage";

const UPLOAD_ATTEMPTS = 3;
const NOTIFY_EVERY_SECONDS = 6 * 3600;
/** Longer than any run may take (the longest job time limit is 12 hours). */
const STALE_RUN_MS = 13 * 3600_000;
/** Offline backups wait on this server for their download, an hour at most. */
const OFFLINE_DIR = join(tmpdir(), "pm-offline-backups");
const OFFLINE_KEEP_MS = 3600_000;
const OFFLINE_TIMEOUT_MS = 60 * 60_000;
const offlineKey = (id: string) => `backup:offline:${id}`;

/** An offline backup as the person who asked for it sees it. */
export interface OfflineBackup {
  id: string;
  userId: string;
  status: "RUNNING" | "READY" | "FAILED";
  fileName: string;
  startedAt: string;
  encrypted: boolean;
  keyFingerprints: string[];
  size?: number;
  sha256?: string;
  error?: string;
}

/** A restore refused before anything was changed, or (UPGRADE_FAILED) one that could not finish. `code` goes to the client as is. */
export class RestoreError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface BackupTarget {
  destination: BackupDestination;
  fileName: string;
  suffix: BackupSuffix;
  keys: BackupKey[];
  trigger: BackupTrigger;
  jobId?: string;
  actorId?: string | null;
  timeoutMinutes: number;
}

export const short = (e: unknown, max = 500): string => (e instanceof Error ? e.message : "unknown error").slice(0, max);
/** The job's time limit stopped it, rather than an error of its own that happened after the limit passed. */
const isAbort = (e: unknown) => (e as Error | null)?.name === "AbortError" || /took too long and was stopped|aborted/i.test((e as Error | null)?.message ?? "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const piece of createReadStream(path)) h.update(piece as Buffer);
  return h.digest("hex");
}

async function isAgeFile(path: string): Promise<boolean> {
  const f = await open(path, "r");
  try {
    const buf = Buffer.alloc(21);
    await f.read(buf, 0, 21, 0);
    return buf.toString("latin1") === "age-encryption.org/v1";
  } finally {
    await f.close();
  }
}

/**
 * Database backups (ADR-019): one run dumps the whole database, checks the dump, encrypts it to the job's age keys when
 * asked and uploads it. Retention deletes a job's older files, only ever those recorded in `BackupRun`.
 */
@Injectable()
export class BackupService implements OnModuleInit {
  private readonly log = new Logger(BackupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly access: AccessService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.ensureKeyCheck();
    // a run whose server stopped mid-way never finishes on its own
    await this.endRunning("Interrupted: the server stopped during this backup", new Date(Date.now() - STALE_RUN_MS));
    // offline backups left from before a restart: their downloads answer "expired"
    await rm(OFFLINE_DIR, { recursive: true, force: true });
  }

  private endRunning(error: string, startedBefore?: Date) {
    return this.prisma.backupRun.updateMany({ where: { status: "RUNNING", startedAt: startedBefore ? { lt: startedBefore } : undefined }, data: { status: "FAILED", finishedAt: new Date(), error } });
  }

  /** An audit write that fails must not turn a finished backup into a failed one. */
  private async auditQuietly(entry: Parameters<AuditService["append"]>[0]): Promise<void> {
    await this.audit.append(entry).catch((e) => this.log.warn(`audit ${entry.action}: ${short(e)}`));
  }

  // ---- The instance key check ----

  /** Proves which AUDIT_HMAC_KEY a database was used with, without revealing it. */
  keyCheck(): string {
    return createHmac("sha256", this.config.AUDIT_HMAC_KEY).update("pm/key-check/v1").digest("hex");
  }

  /** Records the key check on a database that has none. A different one means the server was started with another key. */
  async ensureKeyCheck(): Promise<void> {
    const mine = this.keyCheck();
    await this.prisma.$executeRaw`INSERT INTO "InstanceSettings" ("id", "updatedAt") VALUES (1, now()) ON CONFLICT ("id") DO NOTHING`;
    await this.prisma.instanceSettings.updateMany({ where: { id: 1, keyCheck: null }, data: { keyCheck: mine } });
    const s = await this.prisma.instanceSettings.findUnique({ where: { id: 1 }, select: { keyCheck: true } });
    if (s?.keyCheck !== mine) {
      this.log.error("AUDIT_HMAC_KEY differs from the one this database was used with: two-step secrets and backup destinations cannot be opened");
    }
  }

  // ---- Destinations ----

  sealSecrets(destinationId: string, secrets: S3Secrets | OAuthSecrets): Buffer {
    return sealSecret(this.config.AUDIT_HMAC_KEY, `backup-destination:${destinationId}`, Buffer.from(JSON.stringify(secrets)));
  }

  openSecrets<T extends S3Secrets | OAuthSecrets>(d: Pick<BackupDestination, "id" | "secretsCt">): T {
    if (!d.secretsCt) throw new Error("The destination has no credentials");
    return JSON.parse(openSecret(this.config.AUDIT_HMAC_KEY, `backup-destination:${d.id}`, d.secretsCt).toString()) as T;
  }

  storageFor(d: Pick<BackupDestination, "id" | "kind" | "config" | "secretsCt">): BackupStorage {
    if (d.kind === "S3") return new S3Storage(d.config as S3Config, this.openSecrets<S3Secrets>(d));
    const secrets = this.openSecrets<OAuthSecrets>(d);
    let current = d.secretsCt;
    const hooks: DriveHooks = {
      saveRefreshToken: async (refreshToken) => {
        current = (await this.saveRefreshToken({ id: d.id, secretsCt: current }, secrets, refreshToken)) ?? current;
      },
      // only while the destination still has the settings this storage was made with: a refused stale sign-in (a long
      // run, or an edit being tested before it is saved) must not mark a destination that works since as "Needs sign-in"
      needsAuth: async (message) => {
        await this.prisma.backupDestination.updateMany({ where: { id: d.id, secretsCt: current, config: { equals: d.config as Prisma.InputJsonValue } }, data: { status: "NEEDS_AUTH", lastError: message.slice(0, 300), lastCheckedAt: new Date() } });
      },
    };
    return d.kind === "GDRIVE" ? new GoogleDriveStorage(d.config as GDriveConfig, secrets, hooks) : new OneDriveStorage(d.config as OneDriveConfig, secrets, hooks);
  }

  /**
   * Stores a new refresh token, only while the destination still has the credentials `d` was read with: a long run
   * refreshing its token must not undo an edit or a new Connect made meanwhile. Returns the stored ciphertext, or null.
   */
  async saveRefreshToken(d: Pick<BackupDestination, "id" | "secretsCt">, secrets: OAuthSecrets, refreshToken: string): Promise<Buffer | null> {
    const secretsCt = this.sealSecrets(d.id, { ...secrets, refreshToken });
    const { count } = await this.prisma.backupDestination.updateMany({ where: { id: d.id, secretsCt: d.secretsCt }, data: { secretsCt } });
    return count === 1 ? secretsCt : null;
  }

  /** Tries the destination and records the outcome. Returns the error, or null when it works. */
  async check(d: BackupDestination): Promise<string | null> {
    let error: string | null = null;
    let status: BackupDestination["status"] = "READY";
    try {
      await this.storageFor(d).test();
    } catch (e) {
      error = short(e).slice(0, 300);
      status = e instanceof NeedsAuthError ? "NEEDS_AUTH" : "ERROR";
    }
    await this.prisma.backupDestination.update({ where: { id: d.id }, data: { status, lastCheckedAt: new Date(), lastError: error } });
    return error;
  }

  // ---- Running a backup ----

  /** Runs a job now. Never throws for a failed backup: the run records it. */
  async runJob(jobId: string, trigger: BackupTrigger, actorId?: string | null): Promise<BackupRun> {
    const job = await this.prisma.backupJob.findUniqueOrThrow({ where: { id: jobId }, include: { destination: true } });
    const keys = job.encrypt ? await this.prisma.backupKey.findMany({ where: { id: { in: job.keyIds }, retiredAt: null } }) : [];
    const run = await this.backupTo({ destination: job.destination, fileName: job.fileName, suffix: job.suffix, keys, trigger, jobId, actorId, timeoutMinutes: job.timeoutMinutes }, job.encrypt);
    // updateMany: a job deleted during its run still gets its failure told
    await this.prisma.backupJob.updateMany({ where: { id: jobId }, data: { lastRunAt: run.startedAt, lastStatus: run.status } });
    if (run.status === "FAILED" && job.notifyOnFailure) await this.notifyFailure(jobId, job.name);
    return run;
  }

  /** Dumps the database into `work`, checks the dump, and encrypts it when there are recipients. */
  private async makeFile(work: string, recipients: string[], signal: AbortSignal): Promise<{ path: string; migrations: string[] }> {
    const dumpPath = join(work, "db.dump");
    await dump(this.config.DATABASE_URL, dumpPath, signal);
    await verify(dumpPath, signal);
    const { migrations } = await inspect(dumpPath, signal);
    if (recipients.length === 0) return { path: dumpPath, migrations };
    const path = join(work, "db.dump.age");
    signal.throwIfAborted();
    await encryptFile(dumpPath, path, recipients);
    signal.throwIfAborted();
    await rm(dumpPath);
    return { path, migrations };
  }

  /** Dump, check, encrypt, upload, record. `mustEncrypt` fails the run rather than upload in the clear when no key is left. */
  async backupTo(t: BackupTarget, mustEncrypt = t.keys.length > 0): Promise<BackupRun> {
    const startedAt = new Date();
    const encrypted = mustEncrypt;
    const fileName = backupFileName(t.fileName, t.suffix, startedAt, base32(randomBytes(5)).toLowerCase(), encrypted);
    const run = await this.prisma.backupRun.create({
      data: { jobId: t.jobId, destinationId: t.destination.id, trigger: t.trigger, startedAt, fileName, encrypted, triggeredById: t.actorId ?? null, keyFingerprints: t.keys.map((k) => k.fingerprint) },
    });
    const work = await mkdtemp(join(tmpdir(), "pm-backup-"));
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), t.timeoutMinutes * 60_000);
    try {
      if (encrypted && t.keys.length === 0) throw new Error("Encryption is on but none of the job's keys is active: add a key to the job");
      const { path: finalPath, migrations } = await this.makeFile(work, encrypted ? t.keys.map((k) => k.recipient) : [], abort.signal);
      const sha256 = await sha256File(finalPath);
      const { size } = await stat(finalPath);
      abort.signal.throwIfAborted();
      const storage = this.storageFor(t.destination);
      let remoteId = "";
      for (let attempt = 1; ; attempt++) {
        try {
          ({ remoteId } = await storage.put(finalPath, fileName, abort.signal));
          break;
        } catch (e) {
          if (attempt >= UPLOAD_ATTEMPTS || abort.signal.aborted) throw e;
          await sleep(1000 * attempt * attempt);
        }
      }
      const done = await this.prisma.backupRun.update({
        where: { id: run.id },
        data: { status: "SUCCESS", finishedAt: new Date(), remoteId, sizeBytes: BigInt(size), sha256, schemaVersion: migrations.at(-1) ?? null },
      });
      await this.auditQuietly({ actorId: t.actorId ?? null, action: "backup.run.success", resource: `backup-run:${run.id}`, outcome: "success", detail: { jobId: t.jobId ?? null, trigger: t.trigger, fileName, size, encrypted } });
      return done;
    } catch (e) {
      const error = abort.signal.aborted && isAbort(e) ? `Stopped after ${t.timeoutMinutes} minutes (the job's time limit)` : short(e);
      const failed = await this.prisma.backupRun.update({ where: { id: run.id }, data: { status: "FAILED", finishedAt: new Date(), error } });
      await this.auditQuietly({ actorId: t.actorId ?? null, action: "backup.run.failure", resource: `backup-run:${run.id}`, outcome: "failure", detail: { jobId: t.jobId ?? null, trigger: t.trigger, error } });
      return failed;
    } finally {
      clearTimeout(timer);
      await rm(work, { recursive: true, force: true });
    }
  }

  /** Tells everyone who manages backups, at most once per job every 6 hours. Email follows when SMTP is set up. */
  private async notifyFailure(jobId: string, jobName: string): Promise<void> {
    if ((await this.redis.client.set(`backup:notified:${jobId}`, "1", "EX", NOTIFY_EVERY_SECONDS, "NX")) !== "OK") return;
    const members = await this.prisma.membership.findMany({ where: { suspendedAt: null, user: { status: "ACTIVE" } }, select: { userId: true } });
    // shortcut: checks every active member one by one; fine for hundreds of people, use a grant query for thousands.
    for (const { userId } of members) {
      if (await this.access.holdsOrg(userId, "backup.manage")) await notify(this.prisma, userId, "backup.failed", { jobId, jobName });
    }
  }

  // ---- Offline backup ----

  offlinePath(o: Pick<OfflineBackup, "id" | "encrypted">): string {
    return join(OFFLINE_DIR, `${o.id}.dump${o.encrypted ? ".age" : ""}`);
  }

  async offlineState(id: string): Promise<OfflineBackup | null> {
    const raw = await this.redis.client.get(offlineKey(id));
    return raw ? (JSON.parse(raw) as OfflineBackup) : null;
  }

  /**
   * Makes a backup for one person to download in the browser: dumped, checked and encrypted like a job's, but never
   * uploaded and not in the history. It waits here for an hour.
   * shortcut: the file is on the instance that made it; with several API instances, route downloads back to it (sticky sessions).
   */
  async makeOffline(id: string, userId: string, keys: BackupKey[]): Promise<void> {
    const startedAt = new Date();
    const encrypted = keys.length > 0;
    const state: OfflineBackup = {
      id,
      userId,
      status: "RUNNING",
      fileName: backupFileName("offline-backup", "TIMESTAMP", startedAt, "", encrypted),
      startedAt: startedAt.toISOString(),
      encrypted,
      keyFingerprints: keys.map((k) => k.fingerprint),
    };
    const save = () => this.redis.client.set(offlineKey(id), JSON.stringify(state), "EX", OFFLINE_KEEP_MS / 1000);
    await save();
    let work: string | undefined;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), OFFLINE_TIMEOUT_MS);
    try {
      work = await mkdtemp(join(tmpdir(), "pm-backup-"));
      await mkdir(OFFLINE_DIR, { recursive: true, mode: 0o700 });
      for (const name of await readdir(OFFLINE_DIR)) {
        const old = join(OFFLINE_DIR, name);
        if (Date.now() - (await stat(old)).mtimeMs > OFFLINE_KEEP_MS) await rm(old, { force: true });
      }
      const { path } = await this.makeFile(work, keys.map((k) => k.recipient), abort.signal);
      const file = this.offlinePath(state);
      await rename(path, file);
      setTimeout(() => void rm(file, { force: true }), OFFLINE_KEEP_MS).unref();
      Object.assign(state, { status: "READY", size: (await stat(file)).size, sha256: await sha256File(file) });
    } catch (e) {
      Object.assign(state, { status: "FAILED", error: abort.signal.aborted && isAbort(e) ? "Stopped after 60 minutes" : short(e) });
    } finally {
      clearTimeout(timer);
      if (work) await rm(work, { recursive: true, force: true });
    }
    // retried once: a lost write would leave the page showing "Making the backup…" until the state expires
    await save().catch(save);
  }

  // ---- Retention ----

  private async latestFailed(jobId: string): Promise<boolean> {
    const last = await this.prisma.backupRun.findFirst({ where: { jobId, status: { not: "RUNNING" }, trigger: { not: "PRE_RESTORE" } }, orderBy: { startedAt: "desc" }, select: { status: true } });
    return last?.status === "FAILED";
  }

  /** The job's files a policy would delete now. */
  async preview(jobId: string, rules: RetentionRules): Promise<{ keep: BackupRun[]; remove: BackupRun[]; skipped: string | null }> {
    const runs = await this.prisma.backupRun.findMany({ where: { jobId, status: "SUCCESS", deletedAt: null }, orderBy: { startedAt: "desc" } });
    const skipped = (await this.latestFailed(jobId)) ? "The latest backup failed, so nothing is deleted until one succeeds" : null;
    const { keep, remove } = selectForDeletion(runs, rules);
    return skipped ? { keep: runs, remove: [], skipped } : { keep, remove, skipped };
  }

  async runRetention(policyId: string, actorId?: string | null): Promise<Prisma.JsonObject> {
    const policy = await this.prisma.backupRetention.findUniqueOrThrow({ where: { id: policyId } });
    const { keep, remove, skipped } = await this.preview(policy.jobId, policy);
    let deleted = 0;
    let missing = 0;
    const errors: string[] = [];
    for (const run of remove) {
      try {
        if (!run.destinationId || !run.remoteId) throw new Error("its destination was deleted");
        const destination = await this.prisma.backupDestination.findUniqueOrThrow({ where: { id: run.destinationId } });
        // another live run recording the same object (an older job sharing a file name) keeps the file
        const shared = await this.prisma.backupRun.count({ where: { id: { not: run.id }, destinationId: run.destinationId, remoteId: run.remoteId, status: "SUCCESS", deletedAt: null } });
        const { existed } = shared ? { existed: true } : await this.storageFor(destination).delete(run.remoteId);
        if (!existed) missing++;
        await this.prisma.backupRun.update({ where: { id: run.id }, data: { deletedAt: new Date(), deletedBy: `retention:${policyId}` } });
        await this.audit.append({ actorId: actorId ?? null, action: "backup.file.delete", resource: `backup-run:${run.id}`, outcome: "success", detail: { fileName: run.fileName, policyId, alreadyGone: !existed } });
        deleted++;
      } catch (e) {
        errors.push(`${run.fileName}: ${short(e)}`.slice(0, 300));
      }
    }
    const result: Prisma.JsonObject = { deleted, kept: keep.length, missing, errors: errors.slice(0, 10), skipped };
    await this.prisma.backupRetention.update({ where: { id: policyId }, data: { lastRunAt: new Date(), lastResult: result } });
    await this.audit.append({ actorId: actorId ?? null, action: "backup.retention.run", resource: `backup-retention:${policyId}`, outcome: errors.length ? "failure" : "success", detail: result });
    return result;
  }

  // ---- Restore ----

  /**
   * Replaces the whole database with a backup file. Everything that could refuse it is checked first (the key opens
   * it, it is a dump of this app, not newer than the code, made under the same AUDIT_HMAC_KEY); the replacement itself
   * is one transaction. Everyone is signed out afterwards; passwords and vault data are as they were in the backup.
   */
  async restoreFile(
    file: string,
    identity: string | undefined,
    ctx: { actorId?: string | null; ip?: string; beforeReplace?: () => Promise<void> },
  ): Promise<{ users: number; vaults: number }> {
    const work = await mkdtemp(join(tmpdir(), "pm-restore-"));
    try {
      let dumpPath = file;
      if (await isAgeFile(file)) {
        if (!identity?.trim()) throw new RestoreError("KEY_REQUIRED", "This backup is encrypted: give the private key (AGE-SECRET-KEY-1…) that opens it");
        dumpPath = join(work, "db.dump");
        try {
          await decryptFile(file, dumpPath, identity);
        } catch (e) {
          throw new RestoreError("KEY_INVALID", e instanceof Error && /private key|AGE-SECRET/.test(e.message) ? e.message : "The file could not be decrypted: it is damaged or was changed");
        }
      }
      let migrations: string[];
      let keyCheck: string | null;
      try {
        await verify(dumpPath);
        ({ migrations, keyCheck } = await inspect(dumpPath));
      } catch (e) {
        if (e instanceof Error && /not installed|must be installed/.test(e.message)) throw e;
        throw new RestoreError("NOT_A_BACKUP", "This is not a backup file of this app");
      }
      if (migrations.length === 0) throw new RestoreError("NOT_A_BACKUP", "This is not a backup file of this app");
      const known = new Set(codeMigrations());
      if (migrations.some((m) => !known.has(m))) {
        throw new RestoreError("SCHEMA_NEWER", "This backup was made by a newer version of the app. Update the server first, then restore");
      }
      if (keyCheck && keyCheck !== this.keyCheck()) {
        throw new RestoreError("KEY_MISMATCH", "This backup was made on a server with a different AUDIT_HMAC_KEY. Start this server with the same key as the old one, then restore");
      }

      await ctx.beforeReplace?.();
      await restore(this.config.DATABASE_URL, dumpPath);
      // Prepared statements point at the tables that were just replaced.
      await this.prisma.$disconnect();
      await this.prisma.$connect();
      try {
        await migrateDeploy(this.config.DATABASE_URL);
      } catch (e) {
        throw new RestoreError("UPGRADE_FAILED", `The backup was restored, but bringing it up to this version failed (${short(e)}). Fix the cause and run "prisma migrate deploy", or restore again`);
      }
      // the dump holds the run that made it, still RUNNING
      await this.endRunning("Interrupted: the database was restored from a backup taken during this run");
      await this.prisma.session.deleteMany({});
      await this.ensureKeyCheck();
      const [users, vaults] = await Promise.all([this.prisma.user.count(), this.prisma.vault.count()]);
      await this.audit.append({ actorId: ctx.actorId ?? null, action: "backup.restore", resource: "database", outcome: "success", ip: ctx.ip, detail: { users, vaults, schemaVersion: migrations.at(-1) ?? null } });
      return { users, vaults };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}

export const keyFingerprint = (recipient: string): string | null => {
  const raw = parseRecipient(recipient);
  return raw ? fingerprint(raw) : null;
};
