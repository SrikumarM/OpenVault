import { isPermission, isSelfService, PERMISSIONS, SELF_SERVICE } from "@pm/authorization";

/**
 * Permissions that open vault contents. They come from sharing a vault (which needs a key envelope), never from a role,
 * because a role is handed out by an administrator and an administrator must not be able to read other people's data.
 * The `*.menu.view` permissions only decide whether a menu is shown, so they are fine, and so is `vault.create`: a new vault
 * is empty and only its creator holds its key.
 */
const CONTENT_PREFIXES = ["vault.", "folder.", "item.", "template.", "custom_field.", "sharing.", "export."];
export const isContentPermission = (p: string): boolean => CONTENT_PREFIXES.some((x) => p.startsWith(x)) && !p.endsWith(".menu.view") && p !== "vault.create";

/** May this permission be put in a role? */
export const roleAssignable = (p: string): boolean => isPermission(p) && !isContentPermission(p);

const all = [...PERMISSIONS.keys()];

/** Template files: in the Member role by default, and an organization may take them out (and give them back by role). */
export const TEMPLATE_IO = ["templates.export", "templates.import"];

/**
 * The part of the Member role an organization may switch: self-service (`account.*`), for an organization that wants its
 * administrators to handle, say, passkeys for everyone, and the template files.
 */
export const memberSwitchable = (p: string): boolean => isSelfService(p) || TEMPLATE_IO.includes(p);

/**
 * What everyone in the organization can do: use the app, and manage their own account. Always applied. Only the
 * switchable part (above) can be changed; the rest is kept in step with the code.
 */
const MEMBER = [
  "dashboard.view",
  "vault.menu.view",
  "vault.create",
  "templates.menu.view",
  ...TEMPLATE_IO,
  "sharing.menu.view",
  "import.menu.view",
  "export.menu.view",
  "settings.menu.view",
  ...Object.keys(SELF_SERVICE),
  "preferences.read",
  "preferences.update",
  ...all.filter((p) => p.startsWith("generator.")),
];

// The switchable part comes from the Member role, so an organization that changes it there changes it for auditors too.
const AUDITOR = [
  ...MEMBER.filter((p) => !memberSwitchable(p)),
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

/**
 * Everything assignable except the permissions rated critical: those stay with the owner or are granted one by one.
 * It includes self-service, so administrators keep managing their own sign-in when the Member role no longer lets everyone.
 */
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

/** Which permissions of a built-in role an organization may change: only the Member role's switchable ones. */
export const editableIn = (key: string | null): ((p: string) => boolean) => (key === BASELINE_ROLE_KEY ? memberSwitchable : () => false);
