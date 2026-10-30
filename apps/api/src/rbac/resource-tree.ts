/**
 * The menu tree of the app, kept in the database (`Resource`) and synced from this list at startup. Each node names
 * the permission that decides whether a user sees it; the server prunes the tree for the signed-in user and the web app
 * builds its navigation from the result. Changing the tree means changing this list: a node must point at a real page
 * and a real permission, so it is versioned with the code rather than edited at runtime.
 *
 * `scope: "VAULT"` nodes are decided by the permissions the user has in the vault they are working in.
 */
export interface ResourceDef {
  key: string;
  parent?: string;
  type: "MENU" | "SUBMENU" | "TAB" | "ACTION";
  label: string;
  route?: string;
  /** A lucide icon name; the web app falls back to a plain dot for names it does not know. */
  icon?: string;
  permission?: string;
  access?: "VIEW" | "MANAGE";
  scope?: "ORG" | "VAULT";
}

const action = (parent: string, name: string, label: string, permission: string, scope: "ORG" | "VAULT" = "VAULT", access: "VIEW" | "MANAGE" = "MANAGE"): ResourceDef => ({
  key: `${parent}.action.${name}`,
  parent,
  type: "ACTION",
  label,
  permission,
  scope,
  access,
});

export const RESOURCE_TREE: ResourceDef[] = [
  { key: "overview", type: "MENU", label: "Overview", route: "/dashboard", icon: "LayoutDashboard", permission: "dashboard.view.own" },
  // Organization figures (people, who is online, two-step coverage…) next to your own (ADR-016).
  action("overview", "org_stats", "See organization figures", "dashboard.view.org", "ORG", "VIEW"),

  // "Vaults" is the list of your vaults in the sidebar (and the page that manages them); "Vault" is the open one, whose
  // tabs and actions depend on what you may do in it. The sidebar shows the vault list in place of both.
  { key: "vaults", type: "MENU", label: "Vaults", route: "/vaults", icon: "Vault", permission: "vault.menu.view" },
  action("vaults", "create", "Create vaults", "vault.create", "ORG"),
  { key: "vault", type: "MENU", label: "Vault", route: "/vault", icon: "Vault", permission: "vault.menu.view", scope: "VAULT" },
  { key: "vault.items", parent: "vault", type: "TAB", label: "Logins", permission: "item.read", scope: "VAULT" },
  action("vault.items", "create", "Create items", "item.create"),
  action("vault.items", "duplicate", "Duplicate items", "item.create"),
  action("vault.items", "edit", "Edit items", "item.update"),
  action("vault.items", "delete", "Move items to the recycle bin", "item.delete"),
  // The server never sees plaintext, so these two cannot be enforced there: they decide what the app shows. What the
  // server does enforce is `item.read`, without which it does not send the ciphertext or the key at all.
  action("vault.items", "view_decrypted", "Show passwords", "item.read", "VAULT", "VIEW"),
  action("vault.items", "copy", "Copy passwords", "item.read", "VAULT", "VIEW"),
  action("vault.items", "history", "See earlier versions", "item.history_read", "VAULT", "VIEW"),
  action("vault.items", "share", "Share the vault", "sharing.create"),
  action("vault.items", "folders", "Create and change folders", "folder.create"),
  { key: "vault.trash", parent: "vault", type: "TAB", label: "Recycle bin", permission: "item.restore", scope: "VAULT" },
  action("vault.trash", "purge", "Erase items for good", "item.purge"),
  { key: "vault.settings", parent: "vault", type: "TAB", label: "Vault settings", permission: "vault.update", scope: "VAULT", access: "MANAGE" },

  // Templates live outside any vault: yours and the organization's, usable in every vault.
  { key: "templates", type: "MENU", label: "Templates", route: "/templates", icon: "LayoutTemplate", permission: "templates.menu.view" },
  action("templates", "manage_org", "Manage the organization's templates", "org_template.manage", "ORG"),
  action("templates", "export", "Export templates to a file", "templates.export", "ORG"),
  action("templates", "import", "Import templates from a file", "templates.import", "ORG"),

  { key: "sharing", type: "MENU", label: "Sharing", icon: "Share2" },
  // The menu only: what is shared is decided by each share (ADR-016). A deny on sharing.menu.view hides both pages.
  { key: "sharing.with_me", parent: "sharing", type: "SUBMENU", label: "Shared with me", route: "/sharing", icon: "Inbox", permission: "sharing.menu.view" },
  { key: "sharing.by_me", parent: "sharing", type: "SUBMENU", label: "Shared by me", route: "/sharing/by-me", icon: "Send", permission: "sharing.menu.view" },

  { key: "transfer", type: "MENU", label: "Import/Export", route: "/transfer", icon: "ArrowLeftRight", permission: "import.menu.view" },

  { key: "tools", type: "MENU", label: "Tools", icon: "Wrench" },
  { key: "tools.generator", parent: "tools", type: "SUBMENU", label: "Generator", route: "/generator", icon: "Dices", permission: "generator.menu.view" },

  { key: "admin", type: "MENU", label: "Administration", icon: "ShieldCheck" },
  { key: "admin.audit", parent: "admin", type: "SUBMENU", label: "Audit", route: "/audit", icon: "History", permission: "logs.menu.view" },
  // Other people (any scope). These actions never apply to yourself: the server answers NOT_SELF and the page offers the
  // own-scope actions of Your account in their place.
  { key: "admin.users", parent: "admin", type: "SUBMENU", label: "Users", route: "/access/users", icon: "Users", permission: "member.read" },
  action("admin.users", "invite", "Invite and create users", "member.invite", "ORG"),
  action("admin.users", "reset_mfa", "Reset two-step verification", "member.reset_mfa", "ORG"),
  action("admin.users", "reset_passkeys", "Remove passkeys", "member.reset_passkeys", "ORG"),
  action("admin.users", "revoke_sessions", "Sign people out", "member.revoke_sessions", "ORG"),
  action("admin.users", "unlock_sign_in", "End a sign-in lock after too many wrong passwords", "member.revoke_sessions", "ORG"),
  action("admin.users", "reset_password", "Reset someone's password through recovery escrow (a new Recovery Key)", "escrow.recover_member", "ORG"),
  action("admin.users", "suspend", "Suspend and reactivate", "member.suspend", "ORG"),
  action("admin.users", "remove", "Remove users", "member.remove", "ORG"),
  // A person's own rules on top of their roles (an extra allow, or a deny that always wins), shown in their panel with
  // a "check access" that explains any decision.
  action("admin.users", "rules_read", "See people's rules and check their access", "permission.read", "ORG", "VIEW"),
  action("admin.users", "rules_add", "Add rules for people", "permission.assign", "ORG"),
  action("admin.users", "rules_remove", "Remove people's rules", "permission.revoke", "ORG"),
  // Database backups (ADR-019): jobs, retention, destinations, encryption keys and the history of runs.
  { key: "admin.backups", parent: "admin", type: "SUBMENU", label: "Backups", route: "/backups", icon: "DatabaseBackup", permission: "backup.menu.view" },
  action("admin.backups", "read", "See backup jobs, destinations, keys and history", "backup.read", "ORG", "VIEW"),
  action("admin.backups", "run", "Run a backup now", "backup.run", "ORG"),
  action("admin.backups", "manage", "Create, change, pause and delete backup jobs, retention, destinations and keys", "backup.manage", "ORG"),
  action("admin.backups", "download", "Download backup files", "backup.download", "ORG"),
  { key: "admin.roles", parent: "admin", type: "SUBMENU", label: "Roles", route: "/access/roles", icon: "BadgeCheck", permission: "role.read" },
  action("admin.roles", "create", "Create roles", "role.create", "ORG"),
  action("admin.roles", "update", "Change roles", "role.update", "ORG"),
  action("admin.roles", "delete", "Delete roles", "role.delete", "ORG"),
  action("admin.roles", "assign", "Give roles to people", "role.assign", "ORG"),

  { key: "settings", type: "MENU", label: "Settings", route: "/settings", icon: "Settings", permission: "settings.menu.view" },
  action("settings", "icons", "Manage the organization's icons", "org_icon.manage", "ORG"),
  // One per section of the Settings list (ADR-011); a section shows when the person may change something in it.
  action("settings", "organization", "Change time zone, date format, locale and clipboard clearing", "organization.update", "ORG"),
  action("settings", "registration", "Choose how people can join", "settings.registration.manage", "ORG"),
  action("settings", "escrow", "Turn the organization's recovery escrow on or off", "escrow.manage", "ORG"),
  action("settings", "branding", "Change the name, logo, theme, font and density", "settings.branding.manage", "ORG"),
  action("settings", "security", "Change password length, sign-in limits, allowed origins and addresses", "security.manage", "ORG"),
  action("settings", "retention", "Change how long logs, history, the recycle bin and sessions are kept", "logs.manage_retention", "ORG"),
  // Seeing a section without changing it (ADR-018): the section shows with either its "see" or its "change" permission.
  action("settings", "view_organization", "See the Organization section", "settings.organization.view", "ORG", "VIEW"),
  action("settings", "view_branding", "See the Branding and display section", "settings.branding.view", "ORG", "VIEW"),
  action("settings", "view_security", "See the Security section", "settings.security.view", "ORG", "VIEW"),
  action("settings", "view_retention", "See the Data retention section", "settings.retention.view", "ORG", "VIEW"),
  action("settings", "view_icons", "See the Icons section", "settings.icons.view", "ORG", "VIEW"),

  // Your own account (own scope): everyone has the page; what it lets you change follows the self-service permissions,
  // which an organization can take out of the Member role. Each action's counterpart on other people is under admin.users.
  { key: "account", type: "MENU", label: "Your account", route: "/account", icon: "CircleUserRound" },
  action("account", "passkeys", "Register and remove your passkeys", "account.passkeys.manage", "ORG"),
  action("account", "mfa", "Set up or turn off your authenticator app", "account.mfa.manage", "ORG"),
  action("account", "sessions", "End your sessions", "account.sessions.manage", "ORG"),
  action("account", "password", "Change your password and vault passphrase", "account.password.change", "ORG"),
  action("account", "escrow", "Join or leave recovery escrow", "account.escrow.enroll", "ORG"),
  action("account", "activity", "See your activity", "account.activity.read", "ORG", "VIEW"),
];
