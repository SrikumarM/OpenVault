import { createHash, randomBytes } from "node:crypto";
import { APP_CONFIG, type AppConfig } from "../src/common/config";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/bootstrap";
import { PrismaService } from "../src/common/prisma.service";
import { RedisService } from "../src/common/redis.service";
import { SettingsService } from "../src/settings/settings.service";

export const ORIGIN = "http://localhost:3000";
export const rnd = (n: number): string => randomBytes(n).toString("base64url");
/** The header first-run setup and restore need (the token comes from test/env.ts). */
export const SETUP = { "X-Setup-Token": process.env.SETUP_TOKEN ?? "" };

/** The fingerprint of a base64url public key, as browsers compute it (the server refuses any other). */
export const fp = (publicKey: string): string => createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("base64url");

/** Shape-valid key material. Real clients derive this with packages/crypto (Phase 3). */
export function keyMaterial(email: string, authKey = rnd(32)) {
  const publicKey = rnd(65);
  return {
    publicKey,
    publicKeyFingerprint: fp(publicKey),
    email,
    kdfSalt: rnd(16),
    kdfParams: { alg: "argon2id", m: 65536, t: 3, p: 1 },
    authKey,
    wrappedAccountKey: rnd(60),
    recoveryEnvelope: rnd(60),
    recoveryAuthKey: rnd(32),
    wrappedPrivateKey: rnd(120),
    orgNameCt: rnd(40),
  };
}

export async function createApp(): Promise<INestApplication> {
  const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = mod.createNestApplication();
  configureApp(app);
  await app.init();
  return app;
}

/** Wipes all data and rate-limit counters between tests. */
export async function resetState(app: INestApplication): Promise<void> {
  // Safety: never truncate anything but a database explicitly named for tests.
  const dbName = new URL(app.get<AppConfig>(APP_CONFIG).DATABASE_URL).pathname.slice(1);
  if (!dbName.endsWith("_test")) throw new Error(`Refusing to reset non-test database: ${dbName}`);
  const prisma = app.get(PrismaService);
  await prisma.$executeRawUnsafe(
    'TRUNCATE "AuditEvent","Session","Device","Grant","KeyEnvelope","Item","Folder","Vault","Membership","Team","Role","Organization","Invitation","User","InstanceSettings","BackupRun","BackupRetention","BackupJob","BackupKey","BackupDestination" RESTART IDENTITY CASCADE',
  );
  // the organization's settings are cached for a few seconds: forget the previous test's
  app.get(SettingsService).invalidate();
  const redis = app.get(RedisService).client;
  const keys = await redis.keys("rl:*");
  if (keys.length) await redis.del(...keys);
}
