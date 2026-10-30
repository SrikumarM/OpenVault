/**
 * Permissions in words, grouped by the part of the app they belong to, for the rules people are given (ADR-017). The
 * key stays visible next to each, since that is what the audit log and the access check show.
 */
export interface PermissionInfo {
  group: string;
  label: string;
  /** Opens vault contents: a person's rule may only take it away (Deny); giving it is done by sharing. */
  content: boolean;
}

const GROUP_OF: [string, string][] = [
  ["dashboard.", "Overview"],
  ["vault.", "Vaults"],
  ["item.", "Keys (items in vaults)"],
  ["folder.", "Folders"],
  ["custom_field.", "Custom fields"],
  ["template.", "Templates"],
  ["templates.", "Templates"],
  ["org_template.", "Templates"],
  ["generator.", "Generator"],
  ["sharing.", "Sharing"],
  ["import.", "Import and export"],
  ["export.", "Import and export"],
  ["organization.", "Organization"],
  ["member.", "People"],
  ["team.", "Teams"],
  ["role.", "Roles"],
  ["permission.", "Rules"],
  ["security.", "Security"],
  ["settings.", "Settings"],
  ["preferences.", "Settings"],
  ["org_icon.", "Settings"],
  ["account.", "Your account (self-service)"],
  ["logs.", "Audit and logs"],
  ["audit.", "Audit and logs"],
  ["escrow.", "Recovery escrow"],
  ["backup.", "Backups"],
];

const LABELS: Record<string, string> = {
  "dashboard.view.own": "See Overview with your own figures",
  "dashboard.view.org": "See the organization's figures on Overview",
  "vault.menu.view": "See the Vaults menu",
  "backup.menu.view": "See the Backups menu",
  "backup.read": "See backup jobs, destinations, keys and history",
  "backup.run": "Run a backup now",
  "backup.manage": "Change backup jobs, retention, destinations and keys",
  "backup.download": "Download backup files",
  "vault.create": "Create vaults",
  "vault.read": "Open vaults",
  "vault.update": "Rename and recolour vaults",
  "vault.delete": "Delete vaults",
  "vault.share": "Share whole vaults",
  "item.create": "Add keys",
  "item.read": "See keys",
  "item.update": "Edit keys",
  "item.delete": "Move keys to the recycle bin",
  "item.purge": "Erase keys for good",
  "item.restore": "Restore keys from the recycle bin",
  "item.history_read": "See earlier versions of keys",
  "item.reveal": "Show passwords",
  "item.copy": "Copy passwords",
  "item.share": "Share single keys",
  "item.export": "Export keys",
  "folder.create": "Create folders",
  "folder.read": "See folders",
  "folder.update": "Rename and move folders",
  "folder.delete": "Delete folders",
  "folder.share": "Share folders",
  "custom_field.read": "See custom fields",
  "custom_field.create": "Add custom fields",
  "custom_field.update": "Edit custom fields",
  "custom_field.delete": "Delete custom fields",
  "custom_field.reveal": "Show hidden custom fields",
  "custom_field.copy": "Copy hidden custom fields",
  "template.read": "Use templates",
  "template.manage": "Change your templates",
  "templates.menu.view": "See the Templates menu",
  "templates.export": "Export templates to a file",
  "templates.import": "Import templates from a file",
  "org_template.manage": "Change the organization's templates",
  "generator.menu.view": "See the Generator menu",
  "generator.use": "Generate passwords",
  "sharing.menu.view": "See the Sharing menu",
  "sharing.read": "See shares",
  "sharing.create": "Share with people",
  "sharing.update": "Change shares",
  "sharing.revoke": "Stop sharing",
  "import.menu.view": "See the Import menu",
  "import.execute": "Import",
  "export.menu.view": "See the Export menu",
  "export.execute": "Export",
  "export.encrypted": "Export encrypted files",
  "export.plaintext": "Export readable (plaintext) files",
  "settings.menu.view": "See the Settings menu",
  "settings.organization.view": "See the Organization section",
  "settings.branding.view": "See the Branding and display section",
  "settings.security.view": "See the Security section",
  "settings.retention.view": "See the Data retention section",
  "settings.icons.view": "See the Icons section",
  "settings.branding.manage": "Change branding and display",
  "settings.registration.manage": "Choose how people can join",
  "org_icon.manage": "Change the organization's icons",
  "organization.update": "Change the Organization section",
  "security.manage": "Change the Security section",
  "logs.manage_retention": "Change the Data retention section",
};

const words = (k: string) => {
  const [, ...rest] = k.split(".");
  const t = rest.join(" ").replace(/_/g, " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
};

const CONTENT = ["vault.", "folder.", "item.", "template.", "custom_field.", "sharing.", "export."];
/** The same rule as the server's `isContentPermission`. */
export const isContent = (k: string) => CONTENT.some((p) => k.startsWith(p)) && !k.endsWith(".menu.view") && k !== "vault.create";

export function permissionInfo(key: string): PermissionInfo {
  const group = GROUP_OF.find(([p]) => key.startsWith(p))?.[1] ?? "Other";
  return { group, label: LABELS[key] ?? words(key), content: isContent(key) };
}
