-- Folder and item sharing: a key per shared folder or item, sealed to each recipient.
CREATE TYPE "ScopeType" AS ENUM ('FOLDER', 'ITEM');

CREATE TABLE "ScopeKey" (
    "id" TEXT NOT NULL,
    "vaultId" TEXT NOT NULL,
    "scopeType" "ScopeType" NOT NULL,
    "scopeId" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    "parentWrap" BYTEA NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ScopeKey_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ScopeKey_scopeId_key" ON "ScopeKey"("scopeId");
CREATE INDEX "ScopeKey_vaultId_idx" ON "ScopeKey"("vaultId");
ALTER TABLE "ScopeKey" ADD CONSTRAINT "ScopeKey_vaultId_fkey" FOREIGN KEY ("vaultId") REFERENCES "Vault"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ScopeEnvelope" (
    "id" TEXT NOT NULL,
    "scopeKeyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "envelope" BYTEA NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ScopeEnvelope_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ScopeEnvelope_scopeKeyId_userId_keyVersion_key" ON "ScopeEnvelope"("scopeKeyId", "userId", "keyVersion");
CREATE INDEX "ScopeEnvelope_userId_idx" ON "ScopeEnvelope"("userId");
ALTER TABLE "ScopeEnvelope" ADD CONSTRAINT "ScopeEnvelope_scopeKeyId_fkey" FOREIGN KEY ("scopeKeyId") REFERENCES "ScopeKey"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ScopeEnvelope" ADD CONSTRAINT "ScopeEnvelope_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ScopeTemplate" (
    "scopeKeyId" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "definitionCt" BYTEA NOT NULL,
    CONSTRAINT "ScopeTemplate_pkey" PRIMARY KEY ("scopeKeyId", "templateId")
);
ALTER TABLE "ScopeTemplate" ADD CONSTRAINT "ScopeTemplate_scopeKeyId_fkey" FOREIGN KEY ("scopeKeyId") REFERENCES "ScopeKey"("id") ON DELETE CASCADE ON UPDATE CASCADE;
