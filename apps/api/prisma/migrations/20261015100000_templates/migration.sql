-- AlterTable
ALTER TABLE "Vault" ADD COLUMN     "templateId" TEXT;

-- AlterTable
ALTER TABLE "Folder" ADD COLUMN     "templateId" TEXT;

-- AlterTable
ALTER TABLE "Item" ADD COLUMN     "templateId" TEXT;

-- CreateTable
CREATE TABLE "Template" (
    "id" TEXT NOT NULL,
    "vaultId" TEXT NOT NULL,
    "definitionCt" BYTEA NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "seq" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Template_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Template_vaultId_seq_idx" ON "Template"("vaultId", "seq");

-- CreateIndex
CREATE INDEX "Item_templateId_idx" ON "Item"("templateId");

-- AddForeignKey
ALTER TABLE "Template" ADD CONSTRAINT "Template_vaultId_fkey" FOREIGN KEY ("vaultId") REFERENCES "Vault"("id") ON DELETE CASCADE ON UPDATE CASCADE;
