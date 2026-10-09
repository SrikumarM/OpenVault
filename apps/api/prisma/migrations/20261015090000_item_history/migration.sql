-- CreateEnum
CREATE TYPE "ItemVersionReason" AS ENUM ('UPDATE', 'DELETE');

-- AlterTable
ALTER TABLE "Folder" ADD COLUMN     "binned" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "deleteBatchId" TEXT,
ADD COLUMN     "deletedBy" TEXT;

-- AlterTable
ALTER TABLE "Item" ADD COLUMN     "binned" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "deleteBatchId" TEXT,
ADD COLUMN     "deletedBy" TEXT;

-- CreateTable
CREATE TABLE "ItemVersion" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "vaultId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "wrappedDek" BYTEA NOT NULL,
    "payloadCt" BYTEA NOT NULL,
    "folderId" TEXT,
    "reason" "ItemVersionReason" NOT NULL,
    "batchId" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ItemVersion_itemId_revision_idx" ON "ItemVersion"("itemId", "revision");

-- CreateIndex
CREATE INDEX "ItemVersion_vaultId_reason_idx" ON "ItemVersion"("vaultId", "reason");

-- CreateIndex
CREATE INDEX "Folder_vaultId_binned_idx" ON "Folder"("vaultId", "binned");

-- CreateIndex
CREATE INDEX "Item_vaultId_binned_idx" ON "Item"("vaultId", "binned");

-- AddForeignKey
ALTER TABLE "ItemVersion" ADD CONSTRAINT "ItemVersion_vaultId_fkey" FOREIGN KEY ("vaultId") REFERENCES "Vault"("id") ON DELETE CASCADE ON UPDATE CASCADE;
