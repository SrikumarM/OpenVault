import "reflect-metadata";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { APP_CONFIG, loadConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { HEARTBEAT_KEY, RESTORE_LOCK, RESTORE_LOCK_SECONDS } from "./backup-scheduler";
import type { BackupRun } from "@prisma/client";
import { BackupService, RestoreError, sha256File } from "./backup.service";

/**
 * Restores a backup over a server that is in use (ADR-019 §7 B). Run it with the API stopped:
 *
 *   docker compose stop api
 *   docker compose run --rm api node dist/backups/restore-cli.js --run <runId> --yes-overwrite-everything
 *   docker compose start api
 *
 * Before replacing anything it checks the file and makes a safety backup of the current database (PRE_RESTORE) to
 * the backup's destination, or to --destination.
 */

const USAGE = `Usage: node dist/backups/restore-cli.js (--run <runId> | --file <path>) [--identity <key file>]
       [--destination <id> | --skip-safety-backup] --yes-overwrite-everything`;

// Only what a restore needs: not the scheduler, the mail outbox or the audit forwarder.
@Module({ providers: [{ provide: APP_CONFIG, useFactory: () => loadConfig() }, PrismaService, RedisService, AuditService, AccessService, BackupService] })
class RestoreModule {}

function args(argv: string[]): Map<string, string | true> {
  const out = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) throw new Error(`Unexpected argument ${a}\n${USAGE}`);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) out.set(a.slice(2), argv[++i]!);
    else out.set(a.slice(2), true);
  }
  return out;
}

async function main(): Promise<void> {
  const opt = args(process.argv.slice(2));
  const str = (k: string) => (typeof opt.get(k) === "string" ? (opt.get(k) as string) : undefined);
  if (!opt.has("yes-overwrite-everything")) throw new Error(`This replaces every account, vault and setting with the backup.\n${USAGE}`);
  if (!!str("run") === !!str("file")) throw new Error(USAGE);

  const app = await NestFactory.createApplicationContext(RestoreModule, { logger: ["error", "warn"] });
  const prisma = app.get(PrismaService);
  const redis = app.get(RedisService);
  const backups = app.get(BackupService);
  const work = await mkdtemp(join(tmpdir(), "pm-restore-cli-"));
  let locked = false;
  try {
    if (await redis.client.get(HEARTBEAT_KEY)) throw new Error("The API is running. Stop it first (docker compose stop api) and wait a minute and a half.");
    if ((await redis.client.set(RESTORE_LOCK, "cli", "EX", RESTORE_LOCK_SECONDS, "NX")) !== "OK") throw new Error("A restore is running now");
    locked = true;

    let file = str("file");
    let destinationId = str("destination");
    if (str("run")) {
      const run = await prisma.backupRun.findUnique({ where: { id: str("run") }, include: { destination: true } });
      if (!run || run.status !== "SUCCESS" || run.deletedAt || !run.remoteId || !run.destination) throw new Error("That backup run has no file to restore");
      file = join(work, run.fileName ?? "backup");
      console.log(`Downloading ${run.fileName} from ${run.destination.name}…`);
      await pipeline(await backups.storageFor(run.destination).get(run.remoteId), createWriteStream(file, { mode: 0o600 }));
      if (run.sha256 && (await sha256File(file)) !== run.sha256) throw new Error("The downloaded file differs from the one this run uploaded (SHA-256): it was changed at the destination");
      destinationId ??= run.destination.id;
    }
    const identityPath = str("identity");
    const identity = identityPath ? await readFile(identityPath, "utf8") : undefined;
    const made: { safety?: BackupRun } = {};

    const result = await backups.restoreFile(file!, identity, {
      beforeReplace: async () => {
        if (opt.has("skip-safety-backup")) return console.log("Skipping the safety backup (--skip-safety-backup).");
        if (!destinationId) throw new Error("Name a destination for the safety backup (--destination <id>) or pass --skip-safety-backup");
        const destination = await prisma.backupDestination.findUnique({ where: { id: destinationId } });
        if (!destination) throw new Error("That destination does not exist");
        const keys = await prisma.backupKey.findMany({ where: { retiredAt: null } });
        console.log(`Making a safety backup of the current database to ${destination.name}…`);
        const safety = (made.safety = await backups.backupTo({ destination, fileName: "pre-restore", suffix: "TIMESTAMP_UNIQUE", keys, trigger: "PRE_RESTORE", timeoutMinutes: 120 }));
        if (safety.status !== "SUCCESS") throw new Error(`The safety backup failed, nothing was restored: ${safety.error}`);
        console.log(`Safety backup: ${safety.fileName}`);
      },
    });
    if (made.safety) {
      // its history row was in the database just replaced: record it again, so the safety backup can be found and restored
      const { jobId: _job, destinationId: savedTo, ...rest } = made.safety;
      const kept = savedTo && (await prisma.backupDestination.findUnique({ where: { id: savedTo }, select: { id: true } }));
      await prisma.backupRun.create({ data: { ...rest, destinationId: kept ? savedTo : null } });
      if (!kept) console.log("The safety backup's destination is not in the restored database: find the file there by its name.");
    }
    console.log(`Restored ${result.users} people and ${result.vaults} vaults. Everyone signs in again with their usual password.`);
  } finally {
    if (locked) await redis.client.del(RESTORE_LOCK);
    await rm(work, { recursive: true, force: true });
    await app.close();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof RestoreError ? `Refused (${e.code}): ${e.message}` : e instanceof Error ? e.message : "restore failed");
  process.exit(1);
});
