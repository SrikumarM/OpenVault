-- ADR-016: "dashboard.view" splits into "dashboard.view.own" (your figures) and "dashboard.view.org" (the organization's).
-- Built-in roles are put back in step with the code at startup; custom roles and people's own rules are renamed here.
UPDATE "RolePermission" SET "permission" = 'dashboard.view.own' WHERE "permission" = 'dashboard.view';
UPDATE "Grant" SET "permission" = 'dashboard.view.own' WHERE "permission" = 'dashboard.view';
-- Organization figures used to follow "member.read": custom roles that had it keep seeing them.
INSERT INTO "RolePermission" ("roleId", "permission")
SELECT rp."roleId", 'dashboard.view.org' FROM "RolePermission" rp JOIN "Role" r ON r."id" = rp."roleId"
WHERE rp."permission" = 'member.read' AND r."system" = false
ON CONFLICT DO NOTHING;
-- The same for people given "member.read" as their own rule (an allow keeps allowing, a deny keeps denying).
INSERT INTO "Grant" ("id", "userId", "permission", "effect", "scopeType", "scopeId", "validFrom", "expiresAt", "createdAt")
SELECT gen_random_uuid()::text, g."userId", 'dashboard.view.org', g."effect", g."scopeType", g."scopeId", g."validFrom", g."expiresAt", g."createdAt"
FROM "Grant" g WHERE g."permission" = 'member.read' AND g."scopeType" = 'organization';
