import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { BackupService } from "./backup.service";
import { nextRun } from "./schedule";

const TICK_MS = 30_000;
/** Seen by the restore command, which refuses to replace the database under a running API. */
export const HEARTBEAT_KEY = "backup:heartbeat";
/** Held while a restore replaces the database (setup page or restore command); POST /setup waits for it. */
export const RESTORE_LOCK = "backup:restore";
export const RESTORE_LOCK_SECONDS = 6 * 3600;

const RELEASE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0";

/** Deletes a lock only while `token` still holds it, in one step: a lock that expired and was taken by another run is left alone. */
export async function releaseLock(redis: RedisService, key: string, token: string): Promise<void> {
  await redis.client.eval(RELEASE, 1, key, token);
}

/**
 * Starts due backups and retention policies. Every API instance ticks; a Redis lock per job lets only one of them run
 * it, and runs of one job never overlap. A job that was due while the server was down runs once when it is back, not
 * once per missed time. Disabled in tests, which call `tick()` directly.
 */
@Injectable()
export class BackupScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(BackupScheduler.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly backups: BackupService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    if (this.config.NODE_ENV === "test") return;
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.warn(`backup scheduler: ${e instanceof Error ? e.message : "unknown error"}`)), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Claims a job for `ms`. Returns a release function, or null when another run holds it. */
  async claim(key: string, ms: number): Promise<(() => Promise<void>) | null> {
    const token = `${process.pid}:${Date.now()}`;
    if ((await this.redis.client.set(`backup:lock:${key}`, token, "PX", ms, "NX")) !== "OK") return null;
    // never rejects: callers release in a fire-and-forget `.finally`, where a rejection would end the process
    return () => releaseLock(this.redis, `backup:lock:${key}`, token).catch((e) => this.log.warn(`backup lock ${key} not released: ${e instanceof Error ? e.message : "unknown error"}`));
  }

  /** Starts what is due and returns the started runs' promises (the timer does not wait for them; tests do). */
  async tick(now = new Date()): Promise<Promise<unknown>[]> {
    await this.redis.client.set(HEARTBEAT_KEY, String(now.getTime()), "EX", 90);
    const started: Promise<unknown>[] = [];

    const jobs = await this.prisma.backupJob.findMany({ where: { enabled: true, OR: [{ nextRunAt: null }, { nextRunAt: { lte: now } }] } });
    for (const job of jobs) {
      try {
        const next = nextRun(job.cron, job.timeZone, now);
        if (!job.nextRunAt) {
          // conditional: a job paused since it was read keeps no next run
          await this.prisma.backupJob.updateMany({ where: { id: job.id, enabled: true, nextRunAt: null }, data: { nextRunAt: next } });
          continue;
        }
        const release = await this.claim(`job:${job.id}`, (job.timeoutMinutes + 5) * 60_000);
        if (!release) continue;
        // compare-and-set: an instance that read the job before another one ran it does not run it a second time
        const { count } = await this.prisma.backupJob.updateMany({ where: { id: job.id, nextRunAt: job.nextRunAt }, data: { nextRunAt: next } }).catch(async (e) => {
          await release();
          throw e;
        });
        if (count !== 1) {
          await release();
          continue;
        }
        started.push(this.backups.runJob(job.id, "SCHEDULE").catch((e) => this.log.warn(`backup job ${job.id}: ${e instanceof Error ? e.message : "failed"}`)).finally(release));
      } catch (e) {
        // one broken job (a schedule the parser no longer takes) must not stop the others
        this.log.warn(`backup job ${job.id} not scheduled: ${e instanceof Error ? e.message : "failed"}`);
      }
    }

    const policies = await this.prisma.backupRetention.findMany({ where: { enabled: true, OR: [{ nextRunAt: null }, { nextRunAt: { lte: now } }] }, include: { job: { select: { timeZone: true } } } });
    for (const p of policies) {
      try {
        const next = nextRun(p.cron, p.job.timeZone, now);
        if (!p.nextRunAt) {
          await this.prisma.backupRetention.updateMany({ where: { id: p.id, enabled: true, nextRunAt: null }, data: { nextRunAt: next } });
          continue;
        }
        // a run still uploading is not SUCCESS yet, so retention never sees its file
        const release = await this.claim(`retention:${p.id}`, 30 * 60_000);
        if (!release) continue;
        const { count } = await this.prisma.backupRetention.updateMany({ where: { id: p.id, nextRunAt: p.nextRunAt }, data: { nextRunAt: next } }).catch(async (e) => {
          await release();
          throw e;
        });
        if (count !== 1) {
          await release();
          continue;
        }
        started.push(this.backups.runRetention(p.id).catch((e) => this.log.warn(`retention ${p.id}: ${e instanceof Error ? e.message : "failed"}`)).finally(release));
      } catch (e) {
        this.log.warn(`retention ${p.id} not scheduled: ${e instanceof Error ? e.message : "failed"}`);
      }
    }
    return started;
  }
}
