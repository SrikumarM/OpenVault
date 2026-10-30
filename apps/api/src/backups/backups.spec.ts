import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupFileName, backupJobCreateSchema, backupRetentionCreateSchema } from "@pm/validation";
import { decryptFile, encryptFile, fingerprint, generateIdentity, identityToRecipient, parseIdentity, parseRecipient } from "./age";
import { pgEnv } from "./pg";
import { selectForDeletion } from "./retention-rules";
import { nextRuns, scheduleProblem } from "./schedule";

const dir = mkdtempSync(join(tmpdir(), "pm-backup-spec-"));
const at = (iso: string) => ({ startedAt: new Date(iso), id: iso });

describe("age encryption", () => {
  it.each([0, 1, 65536, 65537, 200_000])("round-trips %i bytes to two recipients, either key opens it", async (size) => {
    const plain = randomBytes(size);
    writeFileSync(join(dir, "p"), plain);
    const a = generateIdentity();
    const b = generateIdentity();
    await encryptFile(join(dir, "p"), join(dir, "c"), [a.recipient, b.recipient]);
    expect(readFileSync(join(dir, "c")).subarray(0, 21).toString()).toBe("age-encryption.org/v1");
    for (const id of [a, b]) {
      await decryptFile(join(dir, "c"), join(dir, "d"), id.identity);
      expect(readFileSync(join(dir, "d")).equals(plain)).toBe(true);
    }
  });

  it("refuses another key and a changed file", async () => {
    writeFileSync(join(dir, "p"), randomBytes(1000));
    const a = generateIdentity();
    await encryptFile(join(dir, "p"), join(dir, "c"), [a.recipient]);
    await expect(decryptFile(join(dir, "c"), join(dir, "d"), generateIdentity().identity)).rejects.toThrow(/other keys/);
    const bytes = readFileSync(join(dir, "c"));
    bytes[bytes.length - 3]! ^= 1;
    writeFileSync(join(dir, "t"), bytes);
    await expect(decryptFile(join(dir, "t"), join(dir, "d"), a.identity)).rejects.toThrow();
  });

  it("opens a file the age-encryption package made (a throwaway test key)", async () => {
    const identity = "AGE-SECRET-KEY-1SQLRQSNMY549U5RACLNWU2JJR295037H83F8L2J7H89WVF5VJMHSA8CR9T";
    expect(identityToRecipient(parseIdentity(identity)!)).toBe("age1mtrp9lps4fjg07c8nzm5peugdcrm46mn4at0y9x4lxukksryjcvquhjvhn");
    const made =
      "YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSA3eEdFbGFFNUp1a3BRQTVvNURteCtvMVFsckxqeUxWdFJDaFRWMDdLUjA4ClpvZ2NHVGxsWmh5UnZyUkdNQnhZbFl0ZGR5K3VURmg1K1A3cGR1ZnFsOVUKLS0tIHJXMll1MEt2TnBDVFEyNlkzanNCWTZtcXppbkViOGluVXc5VmVtd3dVQkkKXqOtvfLOJH23tyUKVmSGut8n2FGgBAG89aGpDv0kI7dSJr3StSWbuQgvKor9iZiz9Nka1KHqziW9oMgUiZfgcOuoUDMn/TiB8FEZzzVPm5mEssSt";
    writeFileSync(join(dir, "official.age"), Buffer.from(made, "base64"));
    await decryptFile(join(dir, "official.age"), join(dir, "d"), identity);
    expect(readFileSync(join(dir, "d"), "utf8")).toBe("made by the age-encryption package, not by this app\n");
  });

  it("reads keys as age-keygen writes them", () => {
    const { identity, recipient } = generateIdentity();
    const file = `# created: 2026-10-29T00:00:00Z\n# public key: ${recipient}\n${identity}\n`;
    expect(identityToRecipient(parseIdentity(file)!)).toBe(recipient);
    expect(parseRecipient(recipient)).toHaveLength(32);
    expect(parseRecipient(recipient.slice(0, -1) + (recipient.endsWith("q") ? "p" : "q"))).toBeNull();
    expect(parseRecipient(recipient.toUpperCase())).toBeNull();
    expect(parseIdentity("AGE-SECRET-KEY-1NOTAKEY")).toBeNull();
    expect(fingerprint(parseRecipient(recipient)!)).toMatch(/^[0-9a-f]{4}(:[0-9a-f]{4}){3}$/);
  });
});

describe("backup file names", () => {
  const when = new Date("2026-10-29T02:00:00Z");
  it("adds the chosen suffix and extension", () => {
    expect(backupFileName("pm-prod", "TIMESTAMP", when, "k3f9q2xa", false)).toBe("pm-prod-20261029-020000Z.dump");
    expect(backupFileName("pm-prod", "UNIQUE", when, "k3f9q2xa", true)).toBe("pm-prod-k3f9q2xa.dump.age");
    expect(backupFileName("pm-prod", "TIMESTAMP_UNIQUE", when, "k3f9q2xa", true)).toBe("pm-prod-20261029-020000Z-k3f9q2xa.dump.age");
  });

  it("refuses names that could leave the folder, and encryption without a key", () => {
    const base = { name: "Nightly", cron: "0 2 * * *", timeZone: "UTC", destinationId: "00000000-0000-4000-8000-000000000000" };
    expect(backupJobCreateSchema.safeParse({ ...base, fileName: "../etc" }).success).toBe(false);
    expect(backupJobCreateSchema.safeParse({ ...base, fileName: "a/b" }).success).toBe(false);
    expect(backupJobCreateSchema.safeParse({ ...base, fileName: "pm-prod_1.x" }).success).toBe(true);
    expect(backupJobCreateSchema.safeParse({ ...base, fileName: "pm", encrypt: true, keyIds: [] }).success).toBe(false);
  });

  it("asks a retention policy for at least one rule", () => {
    const base = { name: "Keep", jobId: "00000000-0000-4000-8000-000000000000" };
    expect(backupRetentionCreateSchema.safeParse(base).success).toBe(false);
    expect(backupRetentionCreateSchema.safeParse({ ...base, keepLast: 7 }).success).toBe(true);
  });
});

describe("schedules", () => {
  it("computes runs in the job's time zone", () => {
    const [first, second] = nextRuns("0 2 * * *", "Asia/Kolkata", 2, new Date("2026-10-29T00:00:00Z"));
    expect(first!.toISOString()).toBe("2026-10-29T20:30:00.000Z");
    expect(second!.toISOString()).toBe("2026-10-30T20:30:00.000Z");
  });

  it("refuses schedules closer than 15 minutes, bad cron and unknown zones", () => {
    expect(scheduleProblem("*/5 * * * *", "UTC")).toMatch(/15 minutes/);
    expect(scheduleProblem("0,10 * * * *", "UTC")).toMatch(/15 minutes/);
    expect(scheduleProblem("*/15 * * * *", "UTC")).toBeNull();
    expect(scheduleProblem("0 2 * * *", "Mars/Olympus")).toMatch(/time zone/);
    expect(scheduleProblem("99 2 * * *", "UTC")).toMatch(/valid schedule/);
  });
});

describe("retention", () => {
  const now = new Date("2026-10-29T12:00:00Z");
  // one backup a day at 02:00 for 60 days, newest first
  const daily = Array.from({ length: 60 }, (_, i) => at(new Date(Date.UTC(2026, 9, 29 - i, 2)).toISOString()));

  it("keeps the last N, and never fewer than minKeep", () => {
    expect(selectForDeletion(daily, { keepLast: 7, minKeep: 3 }, now).keep).toHaveLength(7);
    expect(selectForDeletion(daily, { keepLast: 1, minKeep: 3 }, now).keep).toHaveLength(3);
  });

  it("keeps backups younger than N days", () => {
    const { keep, remove } = selectForDeletion(daily, { keepDays: 10, minKeep: 1 }, now);
    expect(keep).toHaveLength(10);
    expect(remove).toHaveLength(50);
    expect(remove[0]!.startedAt.getTime()).toBeLessThan(now.getTime() - 10 * 86_400_000);
  });

  it("keeps the newest of each day, week and month (GFS), any rule keeping a file wins", () => {
    const twiceADay = daily.flatMap((r) => [at(new Date(r.startedAt.getTime() + 10 * 3600_000).toISOString()), r]);
    const { keep } = selectForDeletion(twiceADay, { keepDaily: 7, keepWeekly: 4, keepMonthly: 3, minKeep: 1 }, now);
    const days = new Set(keep.map((r) => r.startedAt.toISOString().slice(0, 10)));
    expect(keep.length).toBe(days.size); // one per day at most
    expect(keep.every((r) => r.startedAt.getUTCHours() === 12)).toBe(true); // the newer of each day
    expect(keep.some((r) => r.startedAt.toISOString().startsWith("2026-09-30"))).toBe(true); // newest of September
    expect(keep.some((r) => r.startedAt.toISOString().startsWith("2026-08-31"))).toBe(true); // newest of August
  });
});

describe("database connection for the client tools", () => {
  it("takes host, port, user, password and database from DATABASE_URL", () => {
    const env = pgEnv("postgresql://pm%40x:p%2Fss@db.internal:6543/pm_prod?schema=public&sslmode=require");
    expect(env).toMatchObject({ PGHOST: "db.internal", PGPORT: "6543", PGUSER: "pm@x", PGPASSWORD: "p/ss", PGDATABASE: "pm_prod", PGSSLMODE: "require" });
  });
});
