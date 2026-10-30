import { z } from "zod";
import { timeZoneSchema } from "./settings";

/** Database backups (ADR-019). Cron timing and time zones are checked again by the API, which can compute them. */

const idSchema = z.string().uuid();
const nameSchema = z.string().trim().min(1).max(60);

export const BACKUP_SUFFIXES = ["TIMESTAMP", "UNIQUE", "TIMESTAMP_UNIQUE"] as const;
export type BackupSuffix = (typeof BACKUP_SUFFIXES)[number];

/** The part of a backup's file name a person types. The suffix and extension are added to it. */
export const backupFileNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, "Letters, digits, dot, dash and underscore only (at most 80), starting with a letter or digit");

/** Five fields: minute hour day-of-month month day-of-week. */
export const cronSchema = z
  .string()
  .trim()
  .regex(/^\S+(\s+\S+){4}$/, "Five fields: minute hour day month weekday");

const pad = (n: number) => String(n).padStart(2, "0");

/** `YYYYMMDD-HHmmssZ` in UTC, so names sort by time whatever the server's zone. */
export const backupTimestamp = (at: Date): string =>
  `${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}-${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}Z`;

/** `<name>-<suffix>.dump[.age]`, e.g. `pm-prod-20261029-020000Z-k3f9q2xa.dump.age`. `unique` is 8 base32 characters. */
export function backupFileName(name: string, suffix: BackupSuffix, at: Date, unique: string, encrypted: boolean): string {
  const parts = [name];
  if (suffix !== "UNIQUE") parts.push(backupTimestamp(at));
  if (suffix !== "TIMESTAMP") parts.push(unique);
  return `${parts.join("-")}.dump${encrypted ? ".age" : ""}`;
}

// ---- Destinations ----

const s3ConfigSchema = z
  .object({
    /** Leave empty for AWS; any S3-compatible service (MinIO, R2, Wasabi, B2, OCI…) needs its address. */
    endpoint: z.union([z.literal(""), z.string().url().max(300)]).optional(),
    region: z.string().trim().min(1).max(40),
    bucket: z.string().trim().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "Not a valid bucket name"),
    /** A folder inside the bucket, e.g. `keepass/prod`. */
    prefix: z.string().trim().max(200).regex(/^[A-Za-z0-9._\-/]*$/, "Letters, digits, dot, dash, underscore and slash only").optional(),
    forcePathStyle: z.boolean().optional(),
  })
  .strict();
export type S3Config = z.infer<typeof s3ConfigSchema>;

const s3SecretsSchema = z.object({ accessKeyId: z.string().trim().min(1).max(200), secretAccessKey: z.string().min(1).max(200) }).strict();
export type S3Secrets = z.infer<typeof s3SecretsSchema>;

/** Google Drive: the app creates this folder and sees nothing else in the Drive (scope `drive.file`). */
const gdriveConfigSchema = z
  .object({ folderName: z.string().trim().min(1).max(100).regex(/^[^\\/'"]+$/, "No slashes or quotes") })
  .strict();
export type GDriveConfig = z.infer<typeof gdriveConfigSchema>;

/** OneDrive: files go to the app's own folder (Apps/<app name>). `tenant` is common, consumers, organizations, or one directory's id or domain. */
const onedriveConfigSchema = z
  .object({ tenant: z.string().trim().max(100).regex(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/, "A directory id, a domain, or common") })
  .strict();
export type OneDriveConfig = z.infer<typeof onedriveConfigSchema>;

/** The organization's own app registration at Google or Microsoft. The refresh token is added when someone connects. */
const oauthClientSchema = z.object({ clientId: z.string().trim().min(1).max(300), clientSecret: z.string().min(1).max(500) }).strict();
export type OAuthClientSecrets = z.infer<typeof oauthClientSchema>;

export type BackupDestinationKind = "S3" | "GDRIVE" | "ONEDRIVE";
export const destinationConfigSchemas = { S3: s3ConfigSchema, GDRIVE: gdriveConfigSchema, ONEDRIVE: onedriveConfigSchema } as const;
export const destinationSecretsSchemas = { S3: s3SecretsSchema, GDRIVE: oauthClientSchema, ONEDRIVE: oauthClientSchema } as const;

export const backupDestinationCreateSchema = z.discriminatedUnion("kind", [
  z.object({ name: nameSchema, kind: z.literal("S3"), config: s3ConfigSchema, secrets: s3SecretsSchema }).strict(),
  z.object({ name: nameSchema, kind: z.literal("GDRIVE"), config: gdriveConfigSchema, secrets: oauthClientSchema }).strict(),
  z.object({ name: nameSchema, kind: z.literal("ONEDRIVE"), config: onedriveConfigSchema, secrets: oauthClientSchema }).strict(),
]);
export type BackupDestinationCreate = z.infer<typeof backupDestinationCreateSchema>;

/** `config` and `secrets` are checked against the destination's kind by the API. Leaving `secrets` out keeps the stored ones. */
export const backupDestinationUpdateSchema = z
  .object({ name: nameSchema.optional(), config: z.record(z.unknown()).optional(), secrets: z.record(z.unknown()).optional() })
  .strict();
export type BackupDestinationUpdate = z.infer<typeof backupDestinationUpdateSchema>;

// ---- Encryption keys ----

export const ageRecipientSchema = z
  .string()
  .trim()
  .regex(/^age1[02-9ac-hj-np-z]{58}$/, "An age public key starts with age1 and has 62 characters");

export const backupKeyCreateSchema = z.object({ name: nameSchema, recipient: ageRecipientSchema }).strict();
export type BackupKeyCreate = z.infer<typeof backupKeyCreateSchema>;

// ---- Jobs ----

const jobFields = {
  name: nameSchema,
  cron: cronSchema,
  timeZone: timeZoneSchema,
  destinationId: idSchema,
  fileName: backupFileNameSchema,
  suffix: z.enum(BACKUP_SUFFIXES),
  encrypt: z.boolean(),
  keyIds: z.array(idSchema).max(10),
  timeoutMinutes: z.number().int().min(5).max(720),
  notifyOnFailure: z.boolean(),
};

export const backupJobCreateSchema = z
  .object({ ...jobFields, suffix: jobFields.suffix.default("TIMESTAMP"), encrypt: jobFields.encrypt.default(false), keyIds: jobFields.keyIds.default([]), timeoutMinutes: jobFields.timeoutMinutes.default(60), notifyOnFailure: jobFields.notifyOnFailure.default(true) })
  .strict()
  .refine((j) => !j.encrypt || j.keyIds.length > 0, { path: ["keyIds"], message: "Choose at least one key to encrypt to" });
export type BackupJobCreate = z.infer<typeof backupJobCreateSchema>;

export const backupJobUpdateSchema = z.object(jobFields).partial().strict();
export type BackupJobUpdate = z.infer<typeof backupJobUpdateSchema>;

// ---- Retention ----

const keep = (max: number) => z.number().int().min(1).max(max).nullable().optional();
const ruleFields = {
  keepLast: keep(10_000),
  keepDays: keep(3650),
  keepDaily: keep(366),
  keepWeekly: keep(520),
  keepMonthly: keep(240),
  minKeep: z.number().int().min(1).max(1000),
};
const hasRule = (r: { keepLast?: number | null; keepDays?: number | null; keepDaily?: number | null; keepWeekly?: number | null; keepMonthly?: number | null }) =>
  !!(r.keepLast || r.keepDays || r.keepDaily || r.keepWeekly || r.keepMonthly);
const ruleMessage = { path: ["keepLast"], message: "Set at least one rule: last N, younger than N days, or daily/weekly/monthly" };

export const backupRetentionCreateSchema = z
  .object({ name: nameSchema, jobId: idSchema, cron: cronSchema.default("30 3 * * *"), ...ruleFields, minKeep: ruleFields.minKeep.default(3) })
  .strict()
  .refine(hasRule, ruleMessage);
export type BackupRetentionCreate = z.infer<typeof backupRetentionCreateSchema>;

export const backupRetentionUpdateSchema = z.object({ name: nameSchema, cron: cronSchema, ...ruleFields }).partial().strict();
export type BackupRetentionUpdate = z.infer<typeof backupRetentionUpdateSchema>;

/** Which files a policy would delete today, before it is saved. */
export const backupRetentionPreviewSchema = z.object({ jobId: idSchema, ...ruleFields, minKeep: ruleFields.minKeep.default(3) }).strict().refine(hasRule, ruleMessage);
export type BackupRetentionPreview = z.infer<typeof backupRetentionPreviewSchema>;

// ---- Offline backup ----

/** A backup made now and downloaded in the browser, never uploaded. Encrypted to the chosen keys, or not at all. */
export const backupOfflineSchema = z
  .object({ encrypt: z.boolean().default(false), keyIds: z.array(idSchema).max(10).default([]) })
  .strict()
  .refine((o) => !o.encrypt || o.keyIds.length > 0, { path: ["keyIds"], message: "Choose at least one key to encrypt to" });
export type BackupOfflineRequest = z.infer<typeof backupOfflineSchema>;

// ---- History and restore ----

export const backupRunsQuerySchema = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1), jobId: idSchema.optional() }).strict();
export type BackupRunsQuery = z.infer<typeof backupRunsQuerySchema>;

/** First-run restore (ADR-019 §7 A): the uploaded file, and the private key when it is encrypted. Used once, never stored. */
export const setupRestoreSchema = z
  .object({ uploadId: idSchema, identity: z.string().max(500).optional() })
  .strict();
export type SetupRestoreRequest = z.infer<typeof setupRestoreSchema>;
