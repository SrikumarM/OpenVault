export type Risk = "L" | "M" | "H" | "C";

/** Registry from docs/AUTHORIZATION.md §4. Add permissions here; the engine needs no change. */
const L = (...k: string[]) => k.map((key) => [key, "L"] as const);
const M = (...k: string[]) => k.map((key) => [key, "M"] as const);
const H = (...k: string[]) => k.map((key) => [key, "H"] as const);
const C = (...k: string[]) => k.map((key) => [key, "C"] as const);

const ENTRIES = [
  // Overview (ADR-016): your own figures, and the organization's (people, who is online, two-step coverage, roles).
  ...L("dashboard.view.own", "vault.menu.view", "vault.read", "folder.create", "folder.read"),
  ...M("dashboard.view.org"),
  ...M("vault.create", "vault.update", "folder.update", "folder.delete"),
  ...H("vault.delete", "vault.share", "folder.share"),
  ...M("item.create", "item.read", "item.update", "item.history_read", "item.restore"),
  ...H("item.delete", "item.purge", "item.reveal", "item.copy", "item.share", "item.export"),
  ...L("template.read", "templates.menu.view"),
  ...M("template.manage", "org_template.manage"),
  // Template files: export what you can read, import into a library you can change.
  ...L("templates.export"),
  ...M("templates.import"),
  // The organization's icon library (vault and item icons).
  ...M("org_icon.manage"),
  ...M("custom_field.read", "custom_field.create", "custom_field.update", "custom_field.delete"),
  ...H("custom_field.reveal", "custom_field.copy"),
  ...L(
    "generator.menu.view",
    "generator.use",
    "generator.template.create",
    "generator.template.read",
    "generator.template.update",
    "generator.template.delete",
    "generator.template.use",
  ),
  ...L("sharing.menu.view", "sharing.read"),
  ...H("sharing.create", "sharing.update"),
  ...M("sharing.revoke"),
  ...L("organization.read", "member.read", "team.read", "role.read", "permission.read"),
  ...H("organization.update", "member.invite", "member.update", "member.suspend", "member.remove", "member.reset_mfa", "member.reset_passkeys"),
  ...M("member.revoke_sessions"),
  ...M("team.create", "team.update", "team.delete", "team.manage_members"),
  ...C("role.create", "role.update", "role.delete", "role.assign", "permission.assign", "permission.revoke"),
  ...H("security.manage"),
  // The look of the app for everyone: name, logo, theme, font and density (ADR-011).
  ...M("settings.branding.manage"),
  // Seeing a section of Settings without changing it; changing takes the section's own permission (ADR-018).
  ...L("settings.organization.view", "settings.branding.view", "settings.security.view", "settings.retention.view", "settings.icons.view"),
  // Self-service: what a person may do to their own account. Each has an administrative counterpart that acts on
  // someone else (member.reset_passkeys, member.reset_mfa, member.revoke_sessions, escrow.recover_member, audit.read).
  ...L("account.sessions.manage", "account.activity.read"),
  ...M("account.passkeys.manage", "account.mfa.manage", "account.password.change", "account.escrow.enroll"),
  ...L("import.menu.view", "export.menu.view", "settings.menu.view", "preferences.read", "preferences.update"),
  ...M("import.execute", "audit.read", "logs.menu.view", "logs.read"),
  ...H("export.execute", "export.encrypted", "audit.export", "logs.export"),
  ...C("export.plaintext", "logs.manage_retention", "logs.manage_storage", "settings.registration.manage"),
  ...C("escrow.manage", "escrow.recover_member"),
  // Database backups (ADR-019). One dump holds every organization's data, so changing jobs and taking a file away are
  // critical: owners hold them, and an organization may give them to a role ("Backup operators").
  ...L("backup.menu.view"),
  ...M("backup.read"),
  ...H("backup.run"),
  ...C("backup.manage", "backup.download"),
] as const;

export const PERMISSIONS: ReadonlyMap<string, Risk> = new Map(ENTRIES);
export type PermissionKey = (typeof ENTRIES)[number][0];

export const isPermission = (key: string): key is PermissionKey => PERMISSIONS.has(key);
export const riskOf = (key: string): Risk | undefined => PERMISSIONS.get(key);

/**
 * Own and any. A self-service permission acts only on the signed-in person's own account (the routes take no user id,
 * so there is nobody else to name). Its counterpart is the administrative permission that does the same to someone
 * else, and never to yourself; `null` means nobody can do it to someone else, by design (a password never reaches the
 * server). Self-service permissions are in the Member role by default and an organization may take them out of it.
 */
export const SELF_SERVICE: Readonly<Record<string, string | null>> = {
  "account.passkeys.manage": "member.reset_passkeys",
  "account.mfa.manage": "member.reset_mfa",
  "account.sessions.manage": "member.revoke_sessions",
  "account.password.change": null,
  "account.escrow.enroll": "escrow.recover_member",
  "account.activity.read": "audit.read",
};
export const isSelfService = (key: string): boolean => Object.hasOwn(SELF_SERVICE, key);
