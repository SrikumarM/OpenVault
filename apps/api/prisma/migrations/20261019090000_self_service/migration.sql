-- Self-service permissions of the built-in Member role can be changed by an organization; this remembers which
-- defaults were already applied, so a removed one is not put back at the next start.
ALTER TABLE "Role" ADD COLUMN "seededPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Permissions that no longer exist (replaced by the account.* family).
DELETE FROM "RolePermission" WHERE "permission" IN ('security.menu.view', 'security.read', 'session.read', 'session.revoke', 'session.revoke_all', 'device.read', 'device.remove');
DELETE FROM "Grant" WHERE "permission" IN ('security.menu.view', 'security.read', 'session.read', 'session.revoke', 'session.revoke_all', 'device.read', 'device.remove');
