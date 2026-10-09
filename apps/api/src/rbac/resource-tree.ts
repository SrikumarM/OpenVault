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
  { key: "overview", type: "MENU", label: "Overview", route: "/dashboard", icon: "LayoutDashboard", permission: "dashboard.view" },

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
  { key: "vault.templates", parent: "vault", type: "TAB", label: "Templates", permission: "template.manage", scope: "VAULT", access: "MANAGE" },
  { key: "vault.trash", parent: "vault", type: "TAB", label: "Recycle bin", permission: "item.restore", scope: "VAULT" },
  action("vault.trash", "purge", "Erase items for good", "item.purge"),
  { key: "vault.settings", parent: "vault", type: "TAB", label: "Vault settings", permission: "vault.update", scope: "VAULT", access: "MANAGE" },

  { key: "sharing", type: "MENU", label: "Sharing", icon: "Share2" },
  { key: "sharing.with_me", parent: "sharing", type: "SUBMENU", label: "Shared with me", route: "/sharing", icon: "Inbox", permission: "dashboard.view" },
  { key: "sharing.by_me", parent: "sharing", type: "SUBMENU", label: "Shared by me", route: "/sharing/by-me", icon: "Send", permission: "dashboard.view" },

  { key: "transfer", type: "MENU", label: "Import/Export", route: "/transfer", icon: "ArrowLeftRight", permission: "import.menu.view" },

  { key: "tools", type: "MENU", label: "Tools", icon: "Wrench" },
  { key: "tools.generator", parent: "tools", type: "SUBMENU", label: "Generator", route: "/generator", icon: "Dices", permission: "dashboard.view" },

  { key: "admin", type: "MENU", label: "Administration", icon: "ShieldCheck" },
  { key: "admin.audit", parent: "admin", type: "SUBMENU", label: "Audit", route: "/audit", icon: "History", permission: "logs.menu.view" },
  { key: "admin.access", parent: "admin", type: "SUBMENU", label: "Access", route: "/access", icon: "UsersRound", permission: "organization.menu.view" },
  { key: "admin.roles", parent: "admin", type: "SUBMENU", label: "Roles", route: "/access/roles", icon: "BadgeCheck", permission: "role.read" },
  action("admin.roles", "create", "Create roles", "role.create", "ORG"),
  action("admin.roles", "update", "Change roles", "role.update", "ORG"),
  action("admin.roles", "delete", "Delete roles", "role.delete", "ORG"),
  action("admin.roles", "assign", "Give roles to people", "role.assign", "ORG"),

  { key: "settings", type: "MENU", label: "Settings", route: "/settings", icon: "Settings", permission: "settings.menu.view" },
];
