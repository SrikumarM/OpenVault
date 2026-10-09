import { isPermission, PERMISSIONS } from "@pm/authorization";

/**
 * Permissions that open vault contents. They come from sharing a vault (which needs a key envelope), never from a role,
 * because a role is handed out by an administrator and an administrator must not be able to read other people's data.
 * The `*.menu.view` permissions only decide whether a menu is shown, so they are fine.
 */
const CONTENT_PREFIXES = ["vault.", "folder.", "item.", "template.", "custom_field.", "sharing.", "export."];
export const isContentPermission = (p: string): boolean => CONTENT_PREFIXES.some((x) => p.startsWith(x)) && !p.endsWith(".menu.view");

/** May this permission be put in a role? */
export const roleAssignable = (p: string): boolean => isPermission(p) && !isContentPermission(p);

const all = [...PERMISSIONS.keys()];

/** What everyone in the organization can do: use the app, manage their own account. Not editable, always applied. */
const MEMBER = [
  "dashboard.view",
  "vault.menu.view",
  "sharing.menu.view",
  "import.menu.view",
  "export.menu.view",
  "settings.menu.view",
  "security.menu.view",
  "security.read",
  "session.read",
  "session.revoke",
  "device.read",
  "device.remove",
  "preferences.read",
  "preferences.update",
  ...all.filter((p) => p.startsWith("generator.")),
];

const AUDITOR = [
  ...MEMBER,
  "organization.menu.view",
  "organization.read",
  "member.read",
  "role.read",
  "permission.read",
  "logs.menu.view",
  "logs.read",
  "audit.read",
  "audit.export",
  "logs.export",
];

/** Everything assignable except the permissions rated critical: those stay with the owner or are granted one by one. */
const ADMIN = all.filter((p) => roleAssignable(p) && PERMISSIONS.get(p) !== "C");

export interface SystemRole {
  key: "admin" | "auditor" | "member";
  name: string;
  description: string;
  permissions: string[];
}

export const SYSTEM_ROLES: SystemRole[] = [
  { key: "member", name: "Member", description: "Everyone in the organization: use the app and manage your own account.", permissions: [...new Set(MEMBER)].filter(isPermission) },
  { key: "auditor", name: "Auditor", description: "Read the audit log and see who has which role. Cannot change anything.", permissions: [...new Set(AUDITOR)].filter(isPermission) },
  { key: "admin", name: "Admin", description: "Manage people and settings. Critical actions (roles, escrow, plaintext export, registration) stay with owners.", permissions: [...new Set(ADMIN)] },
];

/** The role every active member has, whatever else they are given. */
export const BASELINE_ROLE_KEY = "member";
