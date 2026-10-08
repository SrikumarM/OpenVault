-- AlterTable
ALTER TABLE "Membership" ADD COLUMN     "escrowEnrolledAt" TIMESTAMP(3),
ADD COLUMN     "escrowEnvelope" BYTEA;

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "escrowEnabledAt" TIMESTAMP(3),
ADD COLUMN     "escrowFingerprint" TEXT,
ADD COLUMN     "escrowPublicKey" BYTEA;

