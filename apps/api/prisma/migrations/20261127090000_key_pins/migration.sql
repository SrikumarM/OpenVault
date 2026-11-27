-- Key fingerprints a person checked with colleagues, encrypted in their browser (F3 to F6).
-- AlterTable
ALTER TABLE "User" ADD COLUMN     "keyPinsCt" BYTEA;
