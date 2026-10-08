-- DropIndex
DROP INDEX "Item_vaultId_updatedAt_idx";

-- AlterTable
ALTER TABLE "Folder" ADD COLUMN     "seq" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "revision" SET DEFAULT 1;

-- AlterTable
ALTER TABLE "Item" ADD COLUMN     "seq" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "Folder_vaultId_seq_idx" ON "Folder"("vaultId", "seq");

-- CreateIndex
CREATE INDEX "Item_vaultId_seq_idx" ON "Item"("vaultId", "seq");
