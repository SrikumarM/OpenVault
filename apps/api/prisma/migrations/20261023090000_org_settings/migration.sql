-- Organization settings (ADR-011): one JSON object of registry values, and an uploaded logo.
ALTER TABLE "InstanceSettings" ADD COLUMN "settings" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN "logo" BYTEA;
