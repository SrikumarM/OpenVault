"use client";

import {
  BUILTIN_LIBRARY_ID,
  BUILTIN_TEMPLATES,
  createVault,
  encryptTemplate,
  findSnapshot,
  fromB64u,
  openVault,
  rotateVaultKey,
  sealVaultKeyFor,
  snapshotTemplate,
  type OpenedVault,
  type ServerVault,
  type TemplateDef,
  type UnlockedAccount,
} from "@pm/crypto";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "./api";
import { loadVaultData, type TemplateRow, type VaultData } from "./items";
import { useSession } from "./session";

/**
 * Template libraries. Templates live outside any vault, in two libraries (each a vault of its own on the server): your
 * personal one and the organization's. Using a template in a vault stores a copy there ("snapshot", see
 * `useTemplateInVault`), so everyone who can open the vault can read its items' fields without the library.
 */

export type LibraryScope = "personal" | "organization";

export interface Library {
  scope: LibraryScope;
  vault: OpenedVault;
  templates: Map<string, TemplateRow>;
  /** Personal: always. Organization: people with "Manage the organization's templates". */
  canManage: boolean;
}

/** Built-in templates come with the app (in the code, not a library), so every vault can use them from the start. */
export type TemplateScope = LibraryScope | "builtin";

export const BUILTIN: LibraryTemplate[] = BUILTIN_TEMPLATES.map((t) => ({ scope: "builtin", libraryId: BUILTIN_LIBRARY_ID, id: t.id, revision: t.revision, def: t.def }));

/** A library template (or a built-in one), as offered in pickers. */
export interface LibraryTemplate {
  scope: TemplateScope;
  libraryId: string;
  id: string;
  revision: number;
  def: TemplateDef;
}

interface OrgLibraryInfo extends ServerVault {
  canManage: boolean;
  keyVersion: number;
  pending: { userId: string; email: string; publicKey: string; publicKeyFingerprint: string }[];
  leavers: string[];
}

interface LibrariesResponse {
  personal: ServerVault | null;
  organization: OrgLibraryInfo | null;
  canCreateOrganization: boolean;
}

interface Ctx {
  loaded: boolean;
  personal: Library | null;
  organization: Library | null;
  /** The organization has a library, but nobody has given you its key yet. */
  organizationWaiting: boolean;
  /** Every template you can use: built-in ones first, then yours and the organization's, each sorted by name. */
  templates: LibraryTemplate[];
  find(libraryId: string, templateId: string): LibraryTemplate | null;
  reload(): Promise<void>;
}

const LibrariesCtx = createContext<Ctx | null>(null);
export const useLibraries = (): Ctx => {
  const c = useContext(LibrariesCtx);
  if (!c) throw new Error("LibrariesProvider missing");
  return c;
};

const newest = (v: OpenedVault) => {
  const keyVersion = Math.max(...v.keys.keys());
  return { keyVersion, key: v.keys.get(keyVersion)! };
};

async function createLibrary(account: UnlockedAccount, scope: LibraryScope) {
  const id = crypto.randomUUID();
  const made = await createVault(id, account.publicKey, { name: scope === "personal" ? "My templates" : "Organization templates" });
  await api("POST", "/vaults", { ...made.request, library: scope });
}

/**
 * Upkeep only someone who manages the organization's library can do, because the server cannot seal keys: give the key
 * to members who do not have it yet, and replace it once people have left (they lost access at once; this makes the key
 * they may have kept useless). Fingerprints come from the server here: a template library holds field layouts, not
 * secrets, so it is not worth asking an administrator to compare fingerprints for every newcomer.
 */
async function tendOrganizationLibrary(account: UnlockedAccount, info: OrgLibraryInfo, lib: OpenedVault, myUserId: string | null) {
  if (info.leavers.length) {
    for (const userId of info.leavers) await api("DELETE", `/vaults/${lib.id}/members/${userId}`).catch(() => undefined);
    const { members } = await api<{ members: { userId: string; publicKey: string | null }[] }>("GET", `/vaults/${lib.id}/members`);
    const data = await loadVaultData(lib);
    const feed = await api<{ templates: { id: string; revision: number; definitionCt: string | null; deleted: boolean }[] }>("GET", `/vaults/${lib.id}/changes?cursor=0&limit=1000`);
    const { request } = await rotateVaultKey({
      vaultId: lib.id,
      meta: lib.meta,
      keys: lib.keys,
      items: [],
      folders: [],
      templates: feed.templates.filter((t) => !t.deleted && t.definitionCt && data.templates.has(t.id)).map((t) => ({ id: t.id, revision: t.revision, definitionCt: t.definitionCt! })),
      members: members.filter((m) => m.publicKey).map((m) => ({ userId: m.userId, publicKey: m.userId === myUserId ? account.publicKey : fromB64u(m.publicKey!) })),
      newKeyVersion: info.keyVersion + 1,
    });
    await api("POST", `/vaults/${lib.id}/rotate`, request);
    return true; // keys changed: reload before sealing for newcomers
  }
  const { key, keyVersion } = newest(lib);
  for (const p of info.pending) {
    const envelope = await sealVaultKeyFor(lib.id, keyVersion, key, fromB64u(p.publicKey));
    await api("POST", `/vaults/${lib.id}/members`, { userId: p.userId, keyVersion, envelope, publicKeyFingerprint: p.publicKeyFingerprint, permissions: ["vault.read", "template.read"] }).catch(() => undefined);
  }
  return false;
}

/**
 * Before libraries existed, each vault had its own templates. The first time, copy those of the vaults you own into your
 * personal library (each copy remembers where it came from, so this never copies twice). The vaults keep theirs.
 */
async function bringOverVaultTemplates(personal: Library, vaults: OpenedVault[]): Promise<boolean> {
  const done = new Set([...personal.templates.values()].map((t) => t.def.origin).filter(Boolean));
  const { key, keyVersion } = newest(personal.vault);
  let added = false;
  for (const v of vaults.filter((x) => x.owner !== false && x.kind === "STANDARD")) {
    const data = await loadVaultData(v).catch(() => null);
    for (const t of data?.templates.values() ?? []) {
      if (t.def.source || done.has(t.id)) continue; // copies of library templates are not new templates
      const id = crypto.randomUUID();
      await api("POST", `/vaults/${personal.vault.id}/templates`, { id, definitionCt: await encryptTemplate(key, keyVersion, id, 1, { name: t.def.name, fields: t.def.fields, origin: t.id }) });
      done.add(t.id);
      added = true;
    }
  }
  return added;
}

export function LibrariesProvider({ children }: { children: ReactNode }) {
  const { status, account, email, vaults } = useSession();
  const [state, setState] = useState<{ loaded: boolean; personal: Library | null; organization: Library | null; organizationWaiting: boolean }>({ loaded: false, personal: null, organization: null, organizationWaiting: false });
  const busy = useRef(false);
  const tended = useRef(false);
  const migrated = useRef(false);

  const load = useCallback(async () => {
    if (!account) return;
    const open = async (v: ServerVault, scope: LibraryScope, canManage: boolean): Promise<Library> => {
      const vault = await openVault(account.privateKey, account.publicKey, v);
      return { scope, vault, canManage, templates: (await loadVaultData(vault)).templates };
    };
    let r = await api<LibrariesResponse>("GET", "/libraries");
    let changed = false;
    if (!r.personal) {
      await createLibrary(account, "personal").catch(() => undefined); // another tab may have made it first
      changed = true;
    }
    if (r.canCreateOrganization) {
      await createLibrary(account, "organization").catch(() => undefined);
      changed = true;
    }
    if (changed) r = await api<LibrariesResponse>("GET", "/libraries");

    let org = r.organization;
    if (org && org.canManage && org.envelopes.length && !tended.current) {
      tended.current = true;
      const me = await api<{ user: { id: string } }>("GET", "/auth/me").then((x) => x.user.id).catch(() => null);
      const lib = await openVault(account.privateKey, account.publicKey, org);
      if (await tendOrganizationLibrary(account, org, lib, me).catch(() => false)) {
        r = await api<LibrariesResponse>("GET", "/libraries");
        org = r.organization;
        if (org) await tendOrganizationLibrary(account, org, await openVault(account.privateKey, account.publicKey, org), me).catch(() => undefined);
      }
    }
    const personal = r.personal ? await open(r.personal, "personal", true) : null;
    const organization = org && org.envelopes.length ? await open(org, "organization", org.canManage).catch(() => null) : null;
    setState({ loaded: true, personal, organization, organizationWaiting: !!org && !org.envelopes.length });
  }, [account]);

  useEffect(() => {
    if (status !== "unlocked" || !account) {
      setState({ loaded: false, personal: null, organization: null, organizationWaiting: false });
      tended.current = false;
      migrated.current = false;
      return;
    }
    if (busy.current) return;
    busy.current = true;
    load()
      .catch(() => setState((s) => ({ ...s, loaded: true })))
      .finally(() => {
        busy.current = false;
      });
  }, [status, account, load]);

  // Once per browser and account: bring over templates kept in vaults before libraries existed.
  const personalLib = state.personal;
  useEffect(() => {
    if (!personalLib || migrated.current || !vaults.length) return;
    const flag = `pm.templates.moved:${email ?? ""}`;
    try {
      if (window.localStorage.getItem(flag) === "1") return;
    } catch {
      /* no storage: the origin markers still stop duplicates */
    }
    migrated.current = true;
    void bringOverVaultTemplates(personalLib, vaults)
      .then(async (added) => {
        if (added) await load();
        try {
          window.localStorage.setItem(flag, "1");
        } catch {
          /* ignore */
        }
      })
      .catch(() => undefined);
  }, [personalLib, vaults, email, load]);

  const reload = useCallback(async () => {
    await load();
  }, [load]);

  const value = useMemo<Ctx>(() => {
    const list = (lib: Library | null): LibraryTemplate[] =>
      lib ? [...lib.templates.values()].map((t) => ({ scope: lib.scope, libraryId: lib.vault.id, id: t.id, revision: t.revision, def: t.def })).sort((a, b) => a.def.name.localeCompare(b.def.name)) : [];
    const templates = [...BUILTIN, ...list(state.personal), ...list(state.organization)];
    return {
      ...state,
      templates,
      find: (libraryId, templateId) => templates.find((t) => t.libraryId === libraryId && t.id === templateId) ?? null,
      reload,
    };
  }, [state, reload]);
  return <LibrariesCtx.Provider value={value}>{children}</LibrariesCtx.Provider>;
}

// ---- using a library template in a vault ----

/** What a new item is made from: the classic login form, a template the vault already has, or one from a library. */
export type TemplateChoice = { kind: "login" } | { kind: "vault"; id: string } | { kind: "library"; template: LibraryTemplate };

/** The definition behind a choice, for the form. */
export function choiceDef(choice: TemplateChoice, data: VaultData): TemplateDef | null {
  if (choice.kind === "login") return null;
  if (choice.kind === "vault") return data.templates.get(choice.id)?.def ?? null;
  return choice.template.def;
}

/**
 * What a vault's default template (a copy) stands for now: if the library it came from has a newer revision you can
 * read, that one, else the copy itself. A copy whose library you cannot open is still a fine choice.
 */
export function resolveDefault(vaultTemplateId: string | null, data: VaultData, libs: Pick<Ctx, "find">): TemplateChoice {
  if (!vaultTemplateId) return { kind: "login" };
  const copy = data.templates.get(vaultTemplateId);
  if (!copy) return { kind: "login" };
  const src = copy.def.source;
  const lib = src ? libs.find(src.libraryId, src.templateId) : null;
  // The library template (its newest revision): `templateIdInVault` reuses the vault's copy when it is the same one.
  if (lib) return { kind: "library", template: lib };
  return { kind: "vault", id: vaultTemplateId };
}

/**
 * The id of the vault's copy of a choice, made now if needed. Copies are kept per library revision, so the next item
 * made from the same template reuses it, and editing the library template never changes items that already exist.
 */
export async function templateIdInVault(choice: TemplateChoice, vault: OpenedVault, data: VaultData): Promise<string | null> {
  if (choice.kind === "login") return null;
  if (choice.kind === "vault") return choice.id;
  const t = choice.template;
  const source = { libraryId: t.libraryId, templateId: t.id, revision: t.revision };
  const have = findSnapshot(data.templates.values(), source);
  if (have) return have.id;
  const { key, keyVersion } = newest(vault);
  const id = crypto.randomUUID();
  const def = snapshotTemplate(t.def, source);
  await api("POST", `/vaults/${vault.id}/templates`, { id, definitionCt: await encryptTemplate(key, keyVersion, id, 1, def) });
  data.templates.set(id, { id, revision: 1, def });
  return id;
}
