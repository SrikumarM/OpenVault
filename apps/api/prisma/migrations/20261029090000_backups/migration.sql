-- ADR-019: database backups (destinations, keys, jobs, retention, runs) and the instance key check.
-- CreateEnum
CREATE TYPE "BackupDestinationKind" AS ENUM ('S3', 'GDRIVE', 'ONEDRIVE');

-- CreateEnum
CREATE TYPE "BackupDestinationStatus" AS ENUM ('READY', 'NEEDS_AUTH', 'ERROR');

-- CreateEnum
CREATE TYPE "BackupSuffix" AS ENUM ('TIMESTAMP', 'UNIQUE', 'TIMESTAMP_UNIQUE');

-- CreateEnum
CREATE TYPE "BackupTrigger" AS ENUM ('SCHEDULE', 'MANUAL', 'PRE_RESTORE');

-- CreateEnum
CREATE TYPE "BackupRunStatus" AS ENUM ('RUNNING', 'SUCCESS', 'FAILED');

-- AlterTable
ALTER TABLE "InstanceSettings" ADD COLUMN     "keyCheck" TEXT;

-- CreateTable
CREATE TABLE "BackupDestination" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "BackupDestinationKind" NOT NULL,
    "config" JSONB NOT NULL,
    "secretsCt" BYTEA,
    "status" "BackupDestinationStatus" NOT NULL DEFAULT 'READY',
    "lastCheckedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BackupDestination_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupKey" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retiredAt" TIMESTAMP(3),

    CONSTRAINT "BackupKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupJob" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "cron" TEXT NOT NULL,
    "timeZone" TEXT NOT NULL,
    "destinationId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "suffix" "BackupSuffix" NOT NULL DEFAULT 'TIMESTAMP',
    "encrypt" BOOLEAN NOT NULL DEFAULT false,
    "keyIds" TEXT[],
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "timeoutMinutes" INTEGER NOT NULL DEFAULT 60,
    "notifyOnFailure" BOOLEAN NOT NULL DEFAULT true,
    "nextRunAt" TIMESTAMP(3),
    "lastRunAt" TIMESTAMP(3),
    "lastStatus" "BackupRunStatus",
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BackupJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupRetention" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "keepLast" INTEGER,
    "keepDays" INTEGER,
    "keepDaily" INTEGER,
    "keepWeekly" INTEGER,
    "keepMonthly" INTEGER,
    "minKeep" INTEGER NOT NULL DEFAULT 3,
    "cron" TEXT NOT NULL DEFAULT '30 3 * * *',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "nextRunAt" TIMESTAMP(3),
    "lastRunAt" TIMESTAMP(3),
    "lastResult" JSONB,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BackupRetention_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupRun" (
    "id" TEXT NOT NULL,
    "jobId" TEXT,
    "destinationId" TEXT,
    "trigger" "BackupTrigger" NOT NULL,
    "status" "BackupRunStatus" NOT NULL DEFAULT 'RUNNING',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "fileName" TEXT,
    "remoteId" TEXT,
    "sizeBytes" BIGINT,
    "sha256" TEXT,
    "encrypted" BOOLEAN NOT NULL DEFAULT false,
    "keyFingerprints" TEXT[],
    "schemaVersion" TEXT,
    "error" TEXT,
    "triggeredById" TEXT,
    "deletedAt" TIMESTAMP(3),
    "deletedBy" TEXT,

    CONSTRAINT "BackupRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BackupDestination_name_key" ON "BackupDestination"("name");

-- CreateIndex
CREATE UNIQUE INDEX "BackupKey_recipient_key" ON "BackupKey"("recipient");

-- CreateIndex
CREATE UNIQUE INDEX "BackupJob_name_key" ON "BackupJob"("name");

-- CreateIndex
CREATE INDEX "BackupJob_enabled_nextRunAt_idx" ON "BackupJob"("enabled", "nextRunAt");

-- CreateIndex
CREATE UNIQUE INDEX "BackupRetention_name_key" ON "BackupRetention"("name");

-- CreateIndex
CREATE INDEX "BackupRetention_enabled_nextRunAt_idx" ON "BackupRetention"("enabled", "nextRunAt");

-- CreateIndex
CREATE INDEX "BackupRun_startedAt_idx" ON "BackupRun"("startedAt");

-- CreateIndex
CREATE INDEX "BackupRun_jobId_status_startedAt_idx" ON "BackupRun"("jobId", "status", "startedAt");

-- AddForeignKey
ALTER TABLE "BackupJob" ADD CONSTRAINT "BackupJob_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "BackupDestination"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupRetention" ADD CONSTRAINT "BackupRetention_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "BackupJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupRun" ADD CONSTRAINT "BackupRun_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "BackupJob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupRun" ADD CONSTRAINT "BackupRun_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "BackupDestination"("id") ON DELETE SET NULL ON UPDATE CASCADE;

