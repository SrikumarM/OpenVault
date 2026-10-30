import type { BackupDestinationKind, BackupSuffix, GDriveConfig, OneDriveConfig, S3Config } from "@pm/validation";

/** What the backups API answers (apps/api/src/backups/backups.controller.ts). */

export type RunStatus = "RUNNING" | "SUCCESS" | "FAILED";

interface DestinationBase {
  id: string;
  name: string;
  kind: BackupDestinationKind;
  hasSecrets: boolean;
  status: "READY" | "NEEDS_AUTH" | "ERROR";
  lastCheckedAt: string | null;
  lastError: string | null;
  usedBy: number;
}

export type Destination = DestinationBase & ({ kind: "S3"; config: S3Config } | { kind: "GDRIVE"; config: GDriveConfig } | { kind: "ONEDRIVE"; config: OneDriveConfig });

export const KIND_LABEL: Record<BackupDestinationKind, string> = { S3: "S3-compatible", GDRIVE: "Google Drive", ONEDRIVE: "OneDrive" };

export interface Key {
  id: string;
  name: string;
  recipient: string;
  fingerprint: string;
  usedBy: number;
  createdAt: string;
  retiredAt: string | null;
}

export interface Job {
  id: string;
  name: string;
  cron: string;
  timeZone: string;
  destinationId: string;
  destinationName: string;
  fileName: string;
  suffix: BackupSuffix;
  encrypt: boolean;
  keyIds: string[];
  enabled: boolean;
  timeoutMinutes: number;
  notifyOnFailure: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: RunStatus | null;
  upcoming: string[];
}

export interface Policy {
  id: string;
  name: string;
  jobId: string;
  jobName: string;
  keepLast: number | null;
  keepDays: number | null;
  keepDaily: number | null;
  keepWeekly: number | null;
  keepMonthly: number | null;
  minKeep: number;
  cron: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastResult: { deleted: number; kept: number; missing: number; errors: string[]; skipped: string | null } | null;
}

export interface Run {
  id: string;
  jobId: string | null;
  jobName: string | null;
  destinationName: string | null;
  trigger: "SCHEDULE" | "MANUAL" | "PRE_RESTORE";
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  fileName: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  encrypted: boolean;
  keyFingerprints: string[];
  error: string | null;
  deletedAt: string | null;
  deletedBy: string | null;
}
