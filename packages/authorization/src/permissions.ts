export type Risk = "L" | "M" | "H" | "C";

/** Registry from docs/AUTHORIZATION.md §4. Add permissions here; the engine needs no change. */
const L = (...k: string[]) => k.map((key) => [key, "L"] as const);
const M = (...k: string[]) => k.map((key) => [key, "M"] as const);
const H = (...k: string[]) => k.map((key) => [key, "H"] as const);
const C = (...k: string[]) => k.map((key) => [key, "C"] as const);

const ENTRIES = [
  ...L("dashboard.view", "vault.menu.view", "vault.read", "folder.create", "folder.read"),
  ...M("vault.create", "vault.update", "folder.update", "folder.delete"),
  ...H("vault.delete", "vault.share", "folder.share"),
  ...M("item.create", "item.read", "item.update", "item.history_read", "item.restore"),
  ...H("item.delete", "item.purge", "item.reveal", "item.copy", "item.share", "item.export"),
  ...L("template.read"),
  ...M("template.manage"),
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
  ...L("organization.menu.view", "organization.read", "member.read", "team.read", "role.read", "permission.read"),
  ...H("organization.update", "member.invite", "member.update", "member.suspend", "member.remove"),
  ...M("team.create", "team.update", "team.delete", "team.manage_members"),
  ...C("role.create", "role.update", "role.delete", "role.assign", "permission.assign", "permission.revoke"),
  ...L("security.menu.view", "security.read", "session.read", "device.read"),
  ...H("security.manage"),
  ...M("session.revoke", "session.revoke_all", "device.remove"),
  ...L("import.menu.view", "export.menu.view", "settings.menu.view", "preferences.read", "preferences.update"),
  ...M("import.execute", "audit.read", "logs.menu.view", "logs.read"),
  ...H("export.execute", "export.encrypted", "audit.export", "logs.export"),
  ...C("export.plaintext", "logs.manage_retention", "logs.manage_storage", "settings.registration.manage"),
  ...C("escrow.manage", "escrow.recover_member"),
] as const;

export const PERMISSIONS: ReadonlyMap<string, Risk> = new Map(ENTRIES);
export type PermissionKey = (typeof ENTRIES)[number][0];

export const isPermission = (key: string): key is PermissionKey => PERMISSIONS.has(key);
export const riskOf = (key: string): Risk | undefined => PERMISSIONS.get(key);
