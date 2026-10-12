-- A temporary password set by an administrator for an account that has not signed in yet.
CREATE TABLE "TemporaryPassword" (
    "userId" TEXT NOT NULL,
    "kdfSalt" BYTEA NOT NULL,
    "kdfParams" JSONB NOT NULL,
    "authHash" TEXT NOT NULL,
    "mustChange" BOOLEAN NOT NULL,
    "createdBy" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TemporaryPassword_pkey" PRIMARY KEY ("userId")
);

ALTER TABLE "TemporaryPassword" ADD CONSTRAINT "TemporaryPassword_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
