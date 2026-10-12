-- Several vaults per person, plus template libraries kept in vaults of their own.
CREATE TYPE "VaultKind" AS ENUM ('STANDARD', 'LIBRARY');
ALTER TABLE "Vault" ADD COLUMN "kind" "VaultKind" NOT NULL DEFAULT 'STANDARD';

-- One personal library per person, one library per organization.
CREATE UNIQUE INDEX "Vault_personal_library" ON "Vault"("ownerId") WHERE "kind" = 'LIBRARY' AND "ownerId" IS NOT NULL;
CREATE UNIQUE INDEX "Vault_org_library" ON "Vault"("orgId") WHERE "kind" = 'LIBRARY' AND "ownerId" IS NULL;
CREATE INDEX "Vault_ownerId_idx" ON "Vault"("ownerId");
