-- Organization icons, sharing rules, and indexes for the audit filters and the organization overview.
-- CreateTable
CREATE TABLE "OrgIcon" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "size" INTEGER NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrgIcon_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShareRule" (
    "id" TEXT NOT NULL,
    "vaultId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "ruleCt" BYTEA NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "recipients" JSONB NOT NULL,
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShareRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShareRuleItem" (
    "ruleId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "sharedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShareRuleItem_pkey" PRIMARY KEY ("ruleId","itemId")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrgIcon_orgId_name_key" ON "OrgIcon"("orgId", "name");

-- CreateIndex
CREATE INDEX "ShareRule_createdBy_idx" ON "ShareRule"("createdBy");

-- CreateIndex
CREATE INDEX "ShareRule_vaultId_idx" ON "ShareRule"("vaultId");

-- CreateIndex
CREATE INDEX "ShareRuleItem_itemId_idx" ON "ShareRuleItem"("itemId");

-- CreateIndex
CREATE INDEX "AuditEvent_at_idx" ON "AuditEvent"("at");

-- CreateIndex
CREATE INDEX "AuditEvent_actorId_at_idx" ON "AuditEvent"("actorId", "at");

-- CreateIndex
CREATE INDEX "AuditEvent_action_at_idx" ON "AuditEvent"("action", "at");

-- CreateIndex
CREATE INDEX "Session_lastSeenAt_idx" ON "Session"("lastSeenAt");

-- CreateIndex
CREATE INDEX "Session_createdAt_idx" ON "Session"("createdAt");

-- AddForeignKey
ALTER TABLE "OrgIcon" ADD CONSTRAINT "OrgIcon_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareRule" ADD CONSTRAINT "ShareRule_vaultId_fkey" FOREIGN KEY ("vaultId") REFERENCES "Vault"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareRule" ADD CONSTRAINT "ShareRule_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareRuleItem" ADD CONSTRAINT "ShareRuleItem_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "ShareRule"("id") ON DELETE CASCADE ON UPDATE CASCADE;

