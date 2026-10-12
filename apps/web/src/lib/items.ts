import { decryptFolderNameWith, decryptItemWith, decryptTemplate, keyringFromVault, openScopeKeys, scopeKid, vaultKid, type Keyring, type OpenedVault, type TemplateDef, type TemplateField } from "@pm/crypto";
import { api } from "./api";

/**
 * What is inside an item's encrypted payload. Items without a template use the classic login fields; items with a
 * template keep their values by field id in `values` (the classic fields stay empty).
 */
export interface ItemData {
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
  tags?: string[];
  favorite?: boolean;
  /** YYYY-MM-DD */
  expiresAt?: string;
  values?: Record<string, string>;
  /** "lucide:<Name>" (built in) or "org:<id>" (the organization's library); none shows the first letter. */
  icon?: string;
}
export type LoginData = ItemData;
/** The classic columns used by CSV and encrypted export. */
export type LoginRecord = Pick<ItemData, "title" | "username" | "password" | "url" | "notes">;

export const emptyItem: ItemData = { title: "", username: "", password: "", url: "", notes: "", tags: [], favorite: false, expiresAt: "", values: {} };

export interface ItemRow {
  id: string;
  revision: number;
  keyVersion: number;
  folderId: string | null;
  templateId: string | null;
  updatedAt: string;
  data: ItemData;
}
export interface FolderRow {
  id: string;
  parentId: string | null;
  revision: number;
  templateId: string | null;
  name: string;
}
export interface TemplateRow {
  id: string;
  revision: number;
  def: TemplateDef;
}
/** A shared folder or item of this vault, with the people it is shared with (when the reader may see them). */
export interface ScopeInfo {
  id: string;
  scopeType: "FOLDER" | "ITEM";
  scopeId: string;
  keyVersion: number;
  parentWrap: string;
  members: { userId: string; email: string; level: "read" | "edit"; expiresAt: string | null }[];
}
export interface VaultData {
  items: Map<string, ItemRow>;
  folders: Map<string, FolderRow>;
  templates: Map<string, TemplateRow>;
  /** Every key this reader can use here: vault keys ("vk:N") and the keys of shared folders and items ("sk:..."). */
  ring: Keyring;
  /** Shared folders and items, by the id of the folder or item. */
  scopes: Map<string, ScopeInfo>;
}

export const emptyVaultData = (): VaultData => ({ items: new Map(), folders: new Map(), templates: new Map(), ring: new Map(), scopes: new Map() });

/** The nearest shared folder at or above `folderId`. */
export function folderScopeOf(data: Pick<VaultData, "folders" | "scopes">, folderId: string | null | undefined): ScopeInfo | null {
  let f = folderId ?? null;
  for (let i = 0; f && i < 64; i++) {
    const s = data.scopes.get(f);
    if (s && s.scopeType === "FOLDER") return s;
    f = data.folders.get(f)?.parentId ?? null;
  }
  return null;
}

/**
 * The key to encrypt with at a place in the vault: the item's own share key if the item is shared, else the nearest
 * shared folder's, else the newest vault key. Mirrors what the server checks.
 */
export function writeKey(data: VaultData, vault: OpenedVault, folderId: string | null, itemId?: string): { key: Uint8Array; kid: string } {
  const own = itemId ? data.scopes.get(itemId) : undefined;
  const scope = own && own.scopeType === "ITEM" ? own : folderScopeOf(data, folderId);
  if (scope) {
    const kid = scopeKid(scope.id, scope.keyVersion);
    const key = data.ring.get(kid);
    if (!key) throw new Error("The key of this shared folder is not available");
    return { key, kid };
  }
  const v = Math.max(...vault.keys.keys());
  return { key: vault.keys.get(v)!, kid: vaultKid(v) };
}

/** The key for a folder's name: its own share key if the folder itself is shared, else its parent's place. */
export function folderNameKey(data: VaultData, vault: OpenedVault, folderId: string, parentId: string | null): { key: Uint8Array; kid: string } {
  const own = data.scopes.get(folderId);
  if (own && own.scopeType === "FOLDER") {
    const kid = scopeKid(own.id, own.keyVersion);
    return { key: data.ring.get(kid)!, kid };
  }
  return writeKey(data, vault, parentId);
}

interface Feed {
  items: { id: string; revision: number; keyVersion: number; folderId: string | null; templateId: string | null; wrappedDek: string | null; payloadCt: string | null; updatedAt: string; deleted: boolean }[];
  folders: { id: string; parentId: string | null; revision: number; templateId: string | null; nameCt: string | null; deleted: boolean }[];
  templates: { id: string; revision: number; definitionCt: string | null; deleted: boolean }[];
  cursor: number;
  hasMore: boolean;
}

/** Pulls every change from the server and decrypts the live items, folder names and templates in the browser. */
export async function loadVaultData(vault: OpenedVault): Promise<VaultData> {
  const out = emptyVaultData();
  // Keys first: the vault keys, then the keys of shared folders and items reached through them.
  const { scopes } = await api<{ scopes: ScopeInfo[] }>("GET", `/vaults/${vault.id}/scopes`).catch(() => ({ scopes: [] as ScopeInfo[] }));
  out.ring = await openScopeKeys(keyringFromVault(vault.keys), scopes);
  out.scopes = new Map(scopes.map((s) => [s.scopeId, s]));
  let cursor = 0;
  for (;;) {
    const page = await api<Feed>("GET", `/vaults/${vault.id}/changes?cursor=${cursor}&limit=200`);
    for (const f of page.folders) {
      if (f.deleted || !f.nameCt) out.folders.delete(f.id);
      else out.folders.set(f.id, { id: f.id, parentId: f.parentId, revision: f.revision, templateId: f.templateId, name: await decryptFolderNameWith(out.ring, f, f.nameCt).catch(() => "(unreadable)") });
    }
    for (const t of page.templates) {
      if (t.deleted || !t.definitionCt) out.templates.delete(t.id);
      else {
        const def = await decryptTemplate(vault.keys, t, t.definitionCt).catch(() => null);
        if (def) out.templates.set(t.id, { id: t.id, revision: t.revision, def });
      }
    }
    for (const it of page.items) {
      if (it.deleted || !it.wrappedDek || !it.payloadCt) {
        out.items.delete(it.id);
        continue;
      }
      const data = await decryptItemWith<ItemData>(out.ring, { ...it, wrappedDek: it.wrappedDek, payloadCt: it.payloadCt });
      out.items.set(it.id, { id: it.id, revision: it.revision, keyVersion: it.keyVersion, folderId: it.folderId, templateId: it.templateId, updatedAt: it.updatedAt, data });
    }
    cursor = page.cursor;
    if (!page.hasMore) return out;
  }
}

export async function fetchItems(vault: OpenedVault): Promise<Map<string, ItemRow>> {
  return (await loadVaultData(vault)).items;
}

// ---- helpers shared by the vault page, the dashboard and export ----

/** The template that applies in a folder: the nearest folder up the tree that has one, else the vault's. Mirrors the server. */
export function effectiveTemplateId(folders: Map<string, FolderRow>, vaultTemplateId: string | null | undefined, folderId: string | null): string | null {
  let current = folderId;
  for (let i = 0; current && i < 64; i++) {
    const f = folders.get(current);
    if (!f) break;
    if (f.templateId) return f.templateId;
    current = f.parentId;
  }
  return vaultTemplateId ?? null;
}

export const isSecret = (f: TemplateField): boolean => f.kind === "password" || !!f.sensitive;

/** Folders in tree order with their depth, for pickers and the sidebar. */
export function folderList(folders: Map<string, FolderRow>): { folder: FolderRow; depth: number }[] {
  const kids = new Map<string | null, FolderRow[]>();
  for (const f of folders.values()) {
    const parent = f.parentId && folders.has(f.parentId) ? f.parentId : null;
    kids.set(parent, [...(kids.get(parent) ?? []), f]);
  }
  const out: { folder: FolderRow; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const f of (kids.get(parent) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
      out.push({ folder: f, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export function folderPath(folders: Map<string, FolderRow>, id: string | null): string {
  const parts: string[] = [];
  for (let cur = id, i = 0; cur && i < 64; i++) {
    const f = folders.get(cur);
    if (!f) break;
    parts.unshift(f.name);
    cur = f.parentId;
  }
  return parts.join(" / ") || "Vault root";
}

/** Ids of a folder and everything below it. */
export function subtreeIds(folders: Map<string, FolderRow>, id: string): Set<string> {
  const out = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const f of folders.values()) if (f.parentId && out.has(f.parentId) && !out.has(f.id)) (out.add(f.id), (grew = true));
  }
  return out;
}

/** Every value that must be treated as a secret in this item (for password health checks). */
export function secretsOf(row: { data: ItemData }, tpl: TemplateDef | null | undefined): string[] {
  if (!tpl) return row.data.password ? [row.data.password] : [];
  return tpl.fields.filter((f) => f.kind === "password").map((f) => row.data.values?.[f.id] ?? "").filter(Boolean);
}

/** The line under the title in lists: something recognisable that is not a secret. */
export function subtitleOf(row: { data: ItemData }, tpl: TemplateDef | null | undefined): string {
  if (!tpl) return row.data.username;
  const f = tpl.fields.find((x) => !isSecret(x) && x.kind !== "textarea" && (row.data.values?.[x.id] ?? "") !== "");
  return f ? (row.data.values?.[f.id] ?? "") : "";
}

/** The first link-like value of an item. */
export function linkOf(row: { data: ItemData }, tpl: TemplateDef | null | undefined): string {
  if (!tpl) return row.data.url;
  const f = tpl.fields.find((x) => x.kind === "url" && row.data.values?.[x.id]);
  return f ? (row.data.values?.[f.id] ?? "") : "";
}

/** Text a search looks at. Secret fields and notes are deliberately left out. */
export function searchText(row: { data: ItemData }, tpl: TemplateDef | null | undefined): string {
  const d = row.data;
  const own = tpl ? tpl.fields.filter((f) => !isSecret(f) && f.kind !== "textarea").map((f) => d.values?.[f.id] ?? "") : [d.username, d.url];
  return [d.title, ...own, ...(d.tags ?? [])].join(" ").toLowerCase();
}

export type ExpiryState = "expired" | "soon" | null;
/** `soon` means within the next 30 days. */
export function expiryState(expiresAt: string | undefined, now = Date.now()): ExpiryState {
  if (!expiresAt) return null;
  const t = new Date(`${expiresAt}T23:59:59`).getTime();
  if (Number.isNaN(t)) return null;
  if (t < now) return "expired";
  return t - now <= 30 * 24 * 3600 * 1000 ? "soon" : null;
}

/** Flattens any item to the classic login shape, for CSV and encrypted export. Template fields land in the closest classic column or in the notes. */
export function toLoginRecord(row: { data: ItemData }, tpl: TemplateDef | null | undefined): LoginRecord {
  const d = row.data;
  if (!tpl) return { title: d.title, username: d.username, password: d.password, url: d.url, notes: d.notes };
  const v = (id: string) => d.values?.[id] ?? "";
  const username = tpl.fields.find((f) => !isSecret(f) && (f.kind === "text" || f.kind === "email") && v(f.id));
  const password = tpl.fields.find((f) => f.kind === "password" && v(f.id));
  const url = tpl.fields.find((f) => f.kind === "url" && v(f.id));
  const used = new Set([username?.id, password?.id, url?.id]);
  const extra = tpl.fields.filter((f) => !used.has(f.id) && v(f.id)).map((f) => `${f.label}: ${v(f.id)}`);
  return {
    title: d.title,
    username: username ? v(username.id) : "",
    password: password ? v(password.id) : "",
    url: url ? v(url.id) : "",
    notes: [d.notes, ...extra].filter(Boolean).join("\n"),
  };
}

/** The reverse, for import: spreads classic columns over a template's fields (username, password and URL go to the first field of a fitting kind). */
export function fromLoginRecord(rec: LoginRecord, tpl: TemplateDef | null | undefined): ItemData {
  if (!tpl) return { ...emptyItem, title: rec.title, username: rec.username, password: rec.password, url: rec.url, notes: rec.notes };
  const values: Record<string, string> = Object.fromEntries(tpl.fields.map((f) => [f.id, f.default ?? ""]));
  const put = (f: TemplateField | undefined, v: string) => {
    if (f && v) values[f.id] = v;
  };
  put(tpl.fields.find((f) => !isSecret(f) && (f.kind === "text" || f.kind === "email")), rec.username);
  put(tpl.fields.find((f) => f.kind === "password") ?? tpl.fields.find(isSecret), rec.password);
  put(tpl.fields.find((f) => f.kind === "url"), rec.url);
  return { ...emptyItem, title: rec.title, notes: rec.notes, values };
}
