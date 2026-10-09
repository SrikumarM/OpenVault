-- A vault passphrase separate from the account password. Null: the account password also unlocks the vault.
ALTER TABLE "User" ADD COLUMN "vaultKdfSalt" BYTEA, ADD COLUMN "vaultKdfParams" JSONB;
