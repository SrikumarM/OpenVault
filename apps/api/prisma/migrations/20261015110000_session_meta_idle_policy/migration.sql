-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "ip" TEXT,
ADD COLUMN     "userAgent" TEXT;

-- AlterTable
ALTER TABLE "InstanceSettings" ADD COLUMN     "maxIdleLockMinutes" INTEGER;
