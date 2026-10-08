-- AlterTable
ALTER TABLE "WebAuthnCredential" ADD COLUMN     "prfEnvelope" BYTEA,
ADD COLUMN     "prfSalt" BYTEA;

