-- Why a session ended, so the sign-in screen can say what happened.
ALTER TABLE "Session" ADD COLUMN "endReason" TEXT;

-- The Access menu entry moved into each person's panel in Users; the permission that only showed it is retired.
DELETE FROM "RolePermission" WHERE "permission" = 'organization.menu.view';
DELETE FROM "Grant" WHERE "permission" = 'organization.menu.view';
UPDATE "Role" SET "seededPermissions" = array_remove("seededPermissions", 'organization.menu.view');
