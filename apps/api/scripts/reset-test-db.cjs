/* Empties the TEST database and its Redis db. Refuses anything not named *_test. Used by the e2e run. */
const fs = require("node:fs");
const path = require("node:path");

function env(name) {
  if (process.env[name]) return process.env[name];
  const file = path.join(__dirname, "..", ".env.test");
  if (!fs.existsSync(file)) return undefined;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && m[1] === name) return m[2];
  }
}

(async () => {
  const dbUrl = env("DATABASE_URL");
  const redisUrl = env("REDIS_URL");
  if (!dbUrl || !redisUrl) throw new Error("DATABASE_URL and REDIS_URL are required");
  if (!new URL(dbUrl).pathname.slice(1).endsWith("_test")) throw new Error("Refusing to reset a non-test database");
  const { PrismaClient } = require("@prisma/client");
  const prisma = new PrismaClient({ datasourceUrl: dbUrl });
  await prisma.$executeRawUnsafe(
    'TRUNCATE "AuditEvent","Session","Device","Grant","KeyEnvelope","Item","Folder","Vault","Membership","Team","Role","Organization","Invitation","User","InstanceSettings" RESTART IDENTITY CASCADE',
  );
  await prisma.$disconnect();
  const Redis = require("ioredis");
  const redis = new Redis(redisUrl);
  await redis.flushdb();
  redis.disconnect();
  console.log("test database reset");
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
