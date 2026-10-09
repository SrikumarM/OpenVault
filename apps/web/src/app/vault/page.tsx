"use client";

import { createVault, encryptItemWith, encryptScopeTemplate, scopeKid, type OpenedVault, type TemplateDef } from "@pm/crypto";
import { clsx } from "clsx";
import {
  AlarmClock,
  ArrowLeft,
  Check,
  Copy,
  CopyPlus,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  LayoutTemplate,
  Pencil,
  Plus,
  Search,
  Share2,
  SlidersHorizontal,
  Star,
  Trash2,
  FolderInput,
  UserRound,
  Users,
  Vault as VaultIcon,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { useDialogs } from "@/components/dialogs";
import { MenuButton } from "@/components/menu-button";
import { Modal } from "@/components/modal";
import { ResizeHandle, usePaneWidth } from "@/components/resize-handle";
import { Avatar, Badge, Button, EmptyState, ErrorText, copySecret, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import {
  effectiveTemplateId,
  emptyItem,
  emptyVaultData,
  folderScopeOf,
  writeKey,
  expiryState,
  folderList,
  isSecret,
  linkOf,
  loadVaultData,
  searchText,
  secretsOf,
  subtitleOf,
  subtreeIds,
  type ItemData,
  type ItemRow,
  type VaultData,
} from "@/lib/items";
import { useCan } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { AttachmentsPanel } from "./attachments";
import { FoldersPanel, type Selection } from "./folders-panel";
import { HistoryPanel } from "./history";
import { ItemDetail } from "./item-detail";
import { ItemForm } from "./item-form";
import { SharePanel } from "./share";
import { ShareDialog, type ShareTarget } from "./share-dialog";
import { TemplatesPanel } from "./templates-panel";
import { TrashPanel } from "./trash";
import { VaultSettingsPanel } from "./vault-settings";

interface Editing {
  id: string | null;
  revision: number;
  data: ItemData;
  folderId: string | null;
  templateId: string | null;
  /** The folder the item is in now (existing items only), to tell whether it is being moved. */
  startFolderId: string | null;
}

type View = "items" | "templates" | "settings";

const noData = emptyVaultData;
const defaultsFor = (tpl: TemplateDef | null): Record<string, string> => (tpl ? Object.fromEntries(tpl.fields.map((f) => [f.id, f.default ?? ""])) : {});
const iconBtn = "grid h-8 w-8 place-items-center rounded-lg border border-transparent text-muted transition hover:border-line hover:bg-panel hover:text-brand disabled:pointer-events-none disabled:opacity-40";
const safeHref = (u: string): string | null => (/^https?:\/\//i.test(u) ? u : null);

/** The value "Copy" puts on the clipboard: the first password, else the first other secret. */
function primarySecret(row: ItemRow, tpl: TemplateDef | null): string {
  if (!tpl) return row.data.password;
  const f = tpl.fields.find((x) => x.kind === "password" && row.data.values?.[x.id]) ?? tpl.fields.find((x) => isSecret(x) && row.data.values?.[x.id]);
  return f ? (row.data.values?.[f.id] ?? "") : "";
}

export default function VaultPage() {
  const router = useRouter();
  const { confirm, toast } = useDialogs();
  const { status, account, vaults, email, adopt, reloadVaults, activeVault: active } = useSession();
  const [data, setData] = useState<VaultData>(noData);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [view, setView] = useState<View>("items");
  const [sharing, setSharing] = useState(false);
  const [moving, setMoving] = useState<ItemRow | null>(null);
  const [shareTarget, setShareTarget] = useState<ShareTarget | null>(null);
  const [selection, setSelection] = useState<Selection>({ kind: "all" });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [binCount, setBinCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const creatingFirst = useRef(false);
  const [foldersW, setFoldersW] = usePaneWidth("pm.pane.folders", 236, 180, 360);
  const [detailW, setDetailW] = usePaneWidth("pm.pane.detail", 340, 260, 480);

  // What the screen offers follows what the server says this person may do in this vault.
  const canCreate = useCan("vault.items.action.create");
  const canDuplicate = useCan("vault.items.action.duplicate");
  const canEdit = useCan("vault.items.action.edit");
  const canDelete = useCan("vault.items.action.delete");
  const canReveal = useCan("vault.items.action.view_decrypted");
  const canCopy = useCan("vault.items.action.copy");
  const canHistory = useCan("vault.items.action.history");
  const canShare = useCan("vault.items.action.share");
  const canFolders = useCan("vault.items.action.folders");
  const canTemplates = useCan("vault.templates");
  const canBin = useCan("vault.trash");
  const canSettings = useCan("vault.settings");

  // Links from elsewhere: the top search (?q=) and deep links to a view (?view=settings|share|templates).
  const asked = useRef<string | null>(null);
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    if (p.get("q")) setFilter(p.get("q")!);
    asked.current = p.get("view");
  }, []);
  useEffect(() => {
    const want = asked.current;
    if (!want) return;
    if (want === "settings" && canSettings) setView("settings");
    else if (want === "templates" && canTemplates) setView("templates");
    else if (want === "share" && canShare) setSharing(true);
    else return;
    asked.current = null;
  }, [canSettings, canTemplates, canShare]);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  // The finder (Ctrl+K) filters the list or starts a new login here, without a reload.
  useEffect(() => {
    const onFind = (e: Event) => {
      setView("items");
      setSelection({ kind: "all" });
      setFilter(String((e as CustomEvent<string>).detail ?? ""));
    };
    const onNew = () => window.dispatchEvent(new Event("pm:begin-new"));
    window.addEventListener("pm:find", onFind);
    window.addEventListener("pm:new-login", onNew);
    return () => {
      window.removeEventListener("pm:find", onFind);
      window.removeEventListener("pm:new-login", onNew);
    };
  }, []);

  // First visit: create the personal vault (everyone has exactly one; vaults shared with you do not count).
  useEffect(() => {
    if (status !== "unlocked" || !account) return;
    if (!vaults.some((v) => v.owner !== false)) {
      if (creatingFirst.current) return; // strict mode runs effects twice; one personal vault is enough
      creatingFirst.current = true;
      const id = crypto.randomUUID();
      createVault(id, account.publicKey, { name: "Personal" })
        .then((v) => api("POST", "/vaults", v.request))
        .then(() => api<{ csrfToken: string }>("GET", "/auth/me"))
        .then((me) => adopt(email ?? "", me.csrfToken, account))
        .catch((e) => {
          creatingFirst.current = false;
          setError(e instanceof ApiError ? e.message : "Could not create vault");
        });
    }
  }, [status, account, vaults, email, adopt]);

  // Several syncs can overlap (a save, a folder change, switching vaults). Only the newest one may update the screen,
  // otherwise a slow answer for an older request, or for the vault you just left, would overwrite what is current.
  const syncSeq = useRef(0);
  const sync = useCallback(async (vault: OpenedVault) => {
    const mine = ++syncSeq.current;
    const loaded = await loadVaultData(vault);
    if (mine === syncSeq.current) {
      setData(loaded);
      setLoading(false);
    }
  }, []);

  /** Only the number is needed here; the bin view loads the contents itself. */
  const refreshBin = useCallback(async (vault: OpenedVault) => {
    try {
      const t = await api<{ items: unknown[]; folders: unknown[] }>("GET", `/vaults/${vault.id}/trash`);
      setBinCount(t.items.length + t.folders.length);
    } catch {
      setBinCount(0);
    }
  }, []);
  const reload = useCallback(
    async (vault: OpenedVault) => {
      await sync(vault);
      if (canBin) void refreshBin(vault);
    },
    [sync, refreshBin, canBin],
  );

  const shownVault = useRef<string | null>(null);
  useEffect(() => {
    setSelection({ kind: "all" });
    setSelectedId(null);
    setEditing(null);
    if (shownVault.current !== (active?.id ?? null)) {
      shownVault.current = active?.id ?? null;
      setData(noData());
      setLoading(true);
      setView("items");
    }
    if (active) sync(active).catch(() => setError("Could not load items"));
  }, [active, sync]);
  useEffect(() => {
    if (active && canBin) void refreshBin(active);
  }, [active, canBin, refreshBin]);

  // Drop revealed secrets when the tab is hidden.
  useEffect(() => {
    const hide = () => document.hidden && setRevealed(null);
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, []);

  const tplOf = (id: string | null): TemplateDef | null => (id ? (data.templates.get(id)?.def ?? null) : null);

  function begin(folderId: string | null) {
    if (!active) return;
    const templateId = effectiveTemplateId(data.folders, active.templateId, folderId);
    setEditing({ id: null, revision: 0, data: { ...emptyItem, values: defaultsFor(tplOf(templateId)) }, folderId, templateId, startFolderId: null });
  }
  const beginRef = useRef(begin);
  beginRef.current = begin;
  useEffect(() => {
    const go = () => beginRef.current(null);
    window.addEventListener("pm:begin-new", go);
    return () => window.removeEventListener("pm:begin-new", go);
  }, []);
  const edit = (r: ItemRow) => setEditing({ id: r.id, revision: r.revision, data: { ...emptyItem, ...r.data }, folderId: r.folderId, templateId: r.templateId, startFolderId: r.folderId });

  /** New items follow the template of the folder they are put in, so moving the choice re-derives the fields. */
  function chooseFolder(folderId: string | null) {
    if (!active || !editing) return;
    if (editing.id !== null) return setEditing({ ...editing, folderId });
    const templateId = effectiveTemplateId(data.folders, active.templateId, folderId);
    const changed = templateId !== editing.templateId;
    setEditing({
      ...editing,
      folderId,
      templateId,
      data: changed ? { ...editing.data, username: "", password: "", url: "", values: defaultsFor(tplOf(templateId)) } : editing.data,
    });
  }

  async function save() {
    if (!active || !editing) return;
    setError(null);
    try {
      const payload: ItemData = { ...editing.data, title: editing.data.title.trim() };
      if (editing.id === null) {
        const id = crypto.randomUUID();
        const { key, kid } = writeKey(data, active, editing.folderId);
        const enc = await encryptItemWith(key, kid, id, 1, payload);
        await api("POST", `/vaults/${active.id}/items`, { id, type: editing.templateId ? "custom" : "login", folderId: editing.folderId, templateId: editing.templateId, ...enc });
        // People a folder is shared with need the template to show the new item's fields.
        const share = folderScopeOf(data, editing.folderId);
        const tpl = editing.templateId ? data.templates.get(editing.templateId) : undefined;
        if (share && tpl && data.ring.has(scopeKid(share.id, share.keyVersion))) {
          await api("PUT", `/scopes/${share.id}/templates`, { templateId: tpl.id, definitionCt: await encryptScopeTemplate(data.ring.get(scopeKid(share.id, share.keyVersion))!, share.id, share.keyVersion, tpl.id, tpl.def) });
        }
      } else {
        const rev = editing.revision + 1;
        const { key, kid } = writeKey(data, active, editing.folderId, editing.id);
        const enc = await encryptItemWith(key, kid, editing.id, rev, payload);
        await api("PUT", `/items/${editing.id}`, { baseRevision: editing.revision, ...(editing.folderId !== editing.startFolderId ? { folderId: editing.folderId } : {}), ...enc });
      }
      // Reload before leaving the form, so the next "Edit" always starts from the revision just saved.
      await sync(active);
      setEditing(null);
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "REVISION_CONFLICT"
          ? "This item changed elsewhere. It was reloaded; re-apply your edit."
          : err instanceof ApiError
            ? err.message
            : "Save failed",
      );
      if (err instanceof ApiError && err.code === "REVISION_CONFLICT") {
        setEditing(null);
        await sync(active);
      }
    }
  }

  /** Writes an old version back as a new revision, so the current one is kept in the history as well. */
  async function restoreVersion(itemId: string, revision: number, restored: ItemData): Promise<number> {
    if (!active) return revision;
    const rev = revision + 1;
    const { key, kid } = writeKey(data, active, data.items.get(itemId)?.folderId ?? null, itemId);
    const enc = await encryptItemWith(key, kid, itemId, rev, restored);
    await api("PUT", `/items/${itemId}`, { baseRevision: revision, ...enc });
    await sync(active);
    return rev;
  }

  async function remove(row: ItemRow) {
    if (!active) return;
    const ok = await confirm({ title: `Move "${row.data.title}" to the recycle bin?`, message: "You can restore it from the recycle bin.", confirmLabel: "Move to recycle bin", destructive: true });
    if (!ok) return;
    try {
      await api("DELETE", `/items/${row.id}`, { baseRevision: row.revision });
      if (selectedId === row.id) setSelectedId(null);
      await reload(active);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Delete failed");
    }
  }

  async function duplicate(row: ItemRow) {
    if (!active) return;
    const id = crypto.randomUUID();
    try {
      const { key, kid } = writeKey(data, active, row.folderId);
      const enc = await encryptItemWith(key, kid, id, 1, { ...row.data, title: `${row.data.title} (copy)` });
      await api("POST", `/vaults/${active.id}/items`, { id, type: row.templateId ? "custom" : "login", folderId: row.folderId, templateId: row.templateId, ...enc });
      await sync(active);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not duplicate the item");
    }
  }

  async function move(row: ItemRow, folderId: string | null) {
    if (!active) return;
    try {
      const { key, kid } = writeKey(data, active, folderId, row.id);
      const enc = await encryptItemWith(key, kid, row.id, row.revision + 1, row.data);
      await api("PUT", `/items/${row.id}`, { baseRevision: row.revision, folderId, ...enc });
      await sync(active);
      setMoving(null);
      toast(`Moved "${row.data.title}" to ${folderId ? (data.folders.get(folderId)?.name ?? "the folder") : "the vault root"}.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not move the item");
      setMoving(null);
    }
  }

  async function toggleFavorite(row: ItemRow) {
    if (!active) return;
    try {
      const { key, kid } = writeKey(data, active, row.folderId, row.id);
      const enc = await encryptItemWith(key, kid, row.id, row.revision + 1, { ...row.data, favorite: !row.data.favorite });
      await api("PUT", `/items/${row.id}`, { baseRevision: row.revision, ...enc });
      await sync(active);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not change the favorite");
    }
  }

  async function copy(r: ItemRow, secret: string) {
    await copySecret(secret);
    setCopied(r.id);
    setTimeout(() => setCopied((c) => (c === r.id ? null : c)), 2500);
  }

  if (status !== "unlocked") return null;

  const all = [...data.items.values()];
  const q = filter.trim().toLowerCase();
  const inSelection = (r: ItemRow): boolean => {
    switch (selection.kind) {
      case "favorites":
        return !!r.data.favorite;
      case "expiring":
        return expiryState(r.data.expiresAt) !== null;
      case "tag":
        return (r.data.tags ?? []).includes(selection.tag);
      case "folder":
        return !!r.folderId && subtreeIds(data.folders, selection.id).has(r.folderId);
      default:
        return true;
    }
  };
  const rows = all
    .filter(inSelection)
    .filter((r) => !q || searchText(r, tplOf(r.templateId)).includes(q))
    .sort((a, b) => Number(!!b.data.favorite) - Number(!!a.data.favorite) || a.data.title.localeCompare(b.data.title));

  const listTitle =
    selection.kind === "folder"
      ? (data.folders.get(selection.id)?.name ?? "Folder")
      : selection.kind === "favorites"
        ? "Favorites"
        : selection.kind === "expiring"
          ? "Expiring soon"
          : selection.kind === "tag"
            ? `Tag: ${selection.tag}`
            : "All items";
  const folderTpl = selection.kind === "folder" ? tplOf(effectiveTemplateId(data.folders, active?.templateId, selection.id)) : null;

  const editingTpl = editing ? tplOf(editing.templateId) : null;
  const rootAllowed = !editing || editing.id === null || (effectiveTemplateId(data.folders, active?.templateId, null) === editing.templateId && !folderScopeOf(data, editing.startFolderId));
  const sameShare = (folderId: string | null) => !editing || editing.id === null || (folderScopeOf(data, folderId)?.id ?? null) === (folderScopeOf(data, editing.startFolderId)?.id ?? null);
  const folderOptions = folderList(data.folders)
    .filter(({ folder }) => !editing || editing.id === null || effectiveTemplateId(data.folders, active?.templateId, folder.id) === editing.templateId)
    .filter(({ folder }) => sameShare(folder.id))
    .map(({ folder, depth }) => ({ id: folder.id, label: `${"— ".repeat(depth)}${folder.name}` }));
  const selectedRow = selectedId ? (data.items.get(selectedId) ?? null) : null;
  const members = active?.members ?? 1;

  const viewButton = (v: View, label: string, Icon: typeof LayoutTemplate) => (
    <Button variant={view === v ? "soft" : "ghost"} icon={Icon} aria-pressed={view === v} onClick={() => setView(view === v ? "items" : v)}>
      {label}
    </Button>
  );

  return (
    <AppShell>
      <header className="flex flex-wrap items-center gap-3">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-brand text-on-brand">
          <VaultIcon className="h-5 w-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-bold tracking-tight">{active?.meta.name ?? "Vault"}</h1>
          <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
            <Badge tone={active?.owner === false ? "info" : "brand"}>{active?.owner === false ? "Shared with you" : "Owner"}</Badge>
            <Badge tone="neutral">
              <Users className="h-3 w-3" aria-hidden /> {members} {members === 1 ? "person" : "people"}
            </Badge>
            <span>
              {data.items.size} {data.items.size === 1 ? "item" : "items"} · encrypted on this device
            </span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canShare && (
            <Button variant="ghost" icon={Share2} onClick={() => setSharing(true)}>
              Share
            </Button>
          )}
          {canTemplates && viewButton("templates", "Templates", LayoutTemplate)}
          {canSettings && viewButton("settings", "Vault settings", SlidersHorizontal)}
          {canCreate && view === "items" && selection.kind !== "bin" && (
            <Button icon={Plus} onClick={() => begin(selection.kind === "folder" ? selection.id : null)}>
              New login
            </Button>
          )}
        </div>
      </header>
      <ErrorText error={error} />

      {view !== "items" && active ? (
        <section className="animate-fade-up rounded-2xl border border-line bg-panel shadow-card">
          <div className="flex items-center gap-2 border-b border-line px-4 py-3">
            <button type="button" onClick={() => setView("items")} className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-sm font-medium text-muted hover:bg-brand-soft hover:text-brand">
              <ArrowLeft className="h-4 w-4" aria-hidden /> Back to items
            </button>
            <span className="text-line" aria-hidden>
              /
            </span>
            <h2 className="text-sm font-semibold">{view === "templates" ? "Templates" : "Vault settings"}</h2>
          </div>
          <div className="p-4 sm:p-5">
            {view === "templates" ? (
              <TemplatesPanel vault={active} templates={data.templates} items={data.items} folders={data.folders} onChanged={() => sync(active)} onVaultChanged={reloadVaults} />
            ) : (
              <VaultSettingsPanel vault={active} itemCount={data.items.size} />
            )}
          </div>
        </section>
      ) : (
        <div
          className="overflow-hidden rounded-2xl border border-line bg-panel shadow-card lg:flex lg:h-[calc(100vh-13rem)] lg:min-h-[32rem]"
          style={{ ["--fw" as string]: `${foldersW}px`, ["--dw" as string]: `${detailW}px` }}
        >
          {active && (
            <aside aria-label="Folders" className="max-h-80 overflow-auto border-b border-line bg-raised/40 p-3 lg:max-h-none lg:w-[var(--fw)] lg:shrink-0 lg:border-b-0">
              <FoldersPanel
                canManage={canFolders}
                vault={active}
                folders={data.folders}
                items={data.items}
                templates={data.templates}
                selection={selection}
                onSelect={(s) => {
                  setSelection(s);
                  setSelectedId(null);
                }}
                onChanged={() => reload(active)}
                binCount={canBin ? binCount : null}
                data={data}
                onShare={canShare ? (f) => setShareTarget({ scopeType: "FOLDER", scopeId: f.id, name: f.name }) : undefined}
              />
            </aside>
          )}
          <ResizeHandle label="Resize the folders pane" width={foldersW} onChange={setFoldersW} min={180} max={360} />

          {selection.kind === "bin" && active ? (
            <div className="min-w-0 flex-1 overflow-auto p-4">
              <div className="mb-4">
                <h2 className="flex items-center gap-2 text-base font-semibold">
                  <Trash2 className="h-4 w-4 text-danger" aria-hidden /> Recycle bin
                </h2>
                <p className="text-xs text-muted">Deleted items and folders of this vault. Restore them, or erase them for good.</p>
              </div>
              <TrashPanel ring={data.ring} vault={active} folders={data.folders} templates={data.templates} vaultTemplateId={active.templateId ?? null} onChanged={() => void reload(active)} />
            </div>
          ) : (
            <>
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="space-y-2.5 border-b border-line p-3">
                  <div className="flex items-baseline justify-between gap-2 px-1">
                    <h2 className="truncate text-sm font-semibold">{listTitle}</h2>
                    <p className="shrink-0 text-xs text-muted">
                      {rows.length} {rows.length === 1 ? "item" : "items"}
                      {folderTpl && ` · ${folderTpl.name}`}
                    </p>
                  </div>
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden />
                    <input aria-label="Search" placeholder="Search" className={inputClass + " pl-9"} value={filter} onChange={(e) => setFilter(e.target.value)} />
                  </div>
                </div>

                <div className="min-h-0 flex-1 overflow-auto">
                  {loading ? (
                    <ul aria-hidden className="divide-y divide-line">
                      {[0, 1, 2, 3].map((i) => (
                        <li key={i} className="flex items-center gap-3 px-4 py-3">
                          <span className="h-8 w-8 animate-pulse rounded-xl bg-line/70" />
                          <span className="flex-1 space-y-1.5">
                            <span className="block h-3 w-1/3 animate-pulse rounded bg-line/70" />
                            <span className="block h-2.5 w-1/4 animate-pulse rounded bg-line/50" />
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : rows.length === 0 ? (
                    <div className="p-6">
                      <EmptyState icon={KeyRound} title="No items yet.">
                        {filter || selection.kind !== "all" ? "Nothing matches here." : "Add your first login. It is encrypted in your browser before it leaves this device."}
                      </EmptyState>
                    </div>
                  ) : (
                    <ul className="divide-y divide-line">
                      {rows.map((r) => {
                        const tpl = tplOf(r.templateId);
                        const secret = primarySecret(r, tpl);
                        const link = safeHref(linkOf(r, tpl));
                        const exp = expiryState(r.data.expiresAt);
                        const sub = subtitleOf(r, tpl);
                        const on = selectedId === r.id;
                        const stop = (e: React.SyntheticEvent) => e.stopPropagation();
                        return (
                          <li
                            key={r.id}
                            onClick={() => setSelectedId(r.id)}
                            className={clsx("group relative cursor-pointer px-4 py-2.5 transition", on ? "bg-brand-soft" : "hover:bg-raised")}
                          >
                            {on && <span className="absolute inset-y-1.5 left-0 w-[3px] rounded-r bg-brand" aria-hidden />}
                            <div className="flex items-center justify-between gap-3">
                              <div className="flex min-w-0 items-center gap-3">
                                <Avatar name={r.data.title} size="sm" />
                                <div className="min-w-0">
                                  <p className="flex items-center gap-1.5 text-sm font-semibold">
                                    <span className="truncate">{r.data.title}</span>
                                    <button
                                      type="button"
                                      disabled={!canEdit}
                                      aria-label={r.data.favorite ? `Remove ${r.data.title} from favorites` : `Add ${r.data.title} to favorites`}
                                      aria-pressed={!!r.data.favorite}
                                      onClick={(e) => {
                                        stop(e);
                                        void toggleFavorite(r);
                                      }}
                                      className={clsx("grid h-6 w-6 shrink-0 place-items-center rounded-md transition", r.data.favorite ? "text-warn" : "text-muted/50 hover:text-warn")}
                                    >
                                      <Star className={clsx("h-3.5 w-3.5", r.data.favorite && "fill-current")} aria-hidden />
                                    </button>
                                  </p>
                                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
                                    {sub && <span className="truncate">{sub}</span>}
                                    {tpl && <Badge tone="info">{tpl.name}</Badge>}
                                    {data.scopes.has(r.id) && (
                                      <Badge tone="brand">
                                        <Users className="h-3 w-3" aria-hidden /> Shared
                                      </Badge>
                                    )}
                                    {exp && (
                                      <Badge tone={exp === "expired" ? "danger" : "warn"}>
                                        <AlarmClock className="h-3 w-3" aria-hidden /> {exp === "expired" ? "Expired" : `Expires ${r.data.expiresAt}`}
                                      </Badge>
                                    )}
                                    {(r.data.tags ?? []).map((t) => (
                                      <Badge key={t} tone="brand">
                                        {t}
                                      </Badge>
                                    ))}
                                  </p>
                                </div>
                              </div>
                              <div onClick={stop} className={clsx("flex shrink-0 gap-0.5 transition group-hover:opacity-100 group-focus-within:opacity-100", !on && "lg:opacity-40")}>
                                {canCopy && (
                                  <button type="button" aria-label="Copy" title="Copy password" disabled={!secret} onClick={() => void copy(r, secret)} className={iconBtn}>
                                    {copied === r.id ? <Check className="h-4 w-4 text-ok" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
                                  </button>
                                )}
                                {canReveal && (
                                  <button type="button" aria-label={revealed === r.id ? "Hide" : "Show"} title={revealed === r.id ? "Hide" : "Show"} onClick={() => setRevealed(revealed === r.id ? null : r.id)} className={iconBtn}>
                                    {revealed === r.id ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
                                  </button>
                                )}
                                {canEdit && (
                                  <button type="button" aria-label="Edit" title="Edit" onClick={() => edit(r)} className={iconBtn}>
                                    <Pencil className="h-4 w-4" aria-hidden />
                                  </button>
                                )}
                                <MenuButton
                                  label={`More actions for ${r.data.title}`}
                                  className="self-center"
                                  items={[
                                    ...(canCopy && sub ? [{ label: "Copy username", icon: UserRound, onSelect: () => void navigator.clipboard.writeText(sub) }] : []),
                                    ...(link ? [{ label: "Open website", icon: ExternalLink, onSelect: () => window.open(link, "_blank", "noopener,noreferrer") }] : []),
                                    ...(canShare ? [{ label: data.scopes.has(r.id) ? `Share item (${data.scopes.get(r.id)!.members.length})` : "Share item", icon: Share2, onSelect: () => setShareTarget({ scopeType: "ITEM", scopeId: r.id, name: r.data.title }) }] : []),
                                    ...(canDuplicate ? [{ label: "Duplicate", icon: CopyPlus, onSelect: () => void duplicate(r) }] : []),
                                    ...(canEdit ? [{ label: "Move to folder…", icon: FolderInput, onSelect: () => setMoving(r) }] : []),
                                    ...(canDelete ? [{ label: "Move to recycle bin", icon: Trash2, danger: true, onSelect: () => void remove(r) }] : []),
                                  ]}
                                />
                              </div>
                            </div>
                            {canReveal && revealed === r.id &&
                              (tpl ? (
                                <dl onClick={stop} className="mt-3 animate-pop-in space-y-1.5 rounded-lg border border-line bg-panel px-3 py-2 text-sm">
                                  {tpl.fields
                                    .filter((f) => r.data.values?.[f.id])
                                    .map((f) => (
                                      <div key={f.id} className="grid gap-1 sm:grid-cols-[9rem_1fr]">
                                        <dt className="text-muted">{f.label}</dt>
                                        <dd className="min-w-0 break-all">{isSecret(f) ? <code className="font-mono">{r.data.values?.[f.id]}</code> : f.kind === "checkbox" ? "Yes" : r.data.values?.[f.id]}</dd>
                                      </div>
                                    ))}
                                  {r.data.notes && (
                                    <div className="grid gap-1 sm:grid-cols-[9rem_1fr]">
                                      <dt className="text-muted">Notes</dt>
                                      <dd className="whitespace-pre-wrap break-words">{r.data.notes}</dd>
                                    </div>
                                  )}
                                  {secretsOf(r, tpl).length === 0 && !r.data.notes && Object.values(r.data.values ?? {}).every((v) => !v) && <p className="text-muted">Nothing filled in yet.</p>}
                                </dl>
                              ) : (
                                <code onClick={stop} className="mt-3 block animate-pop-in break-all rounded-lg border border-line bg-panel px-3 py-2 font-mono text-sm">
                                  {r.data.password}
                                </code>
                              ))}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
              <ResizeHandle label="Resize the details pane" width={detailW} onChange={setDetailW} dir={-1} min={260} max={480} />
              <aside aria-label="Item details" className="hidden overflow-auto border-l border-line bg-panel xl:block xl:w-[var(--dw)] xl:shrink-0">
                {active && (
                  <ItemDetail
                    row={selectedRow}
                    template={selectedRow ? tplOf(selectedRow.templateId) : null}
                    folders={data.folders}
                    canReveal={canReveal}
                    canCopy={canCopy}
                    onClose={() => setSelectedId(null)}
                    history={
                      selectedRow && canHistory ? (
                        <HistoryPanel
                          ring={data.ring}
                          key={`${selectedRow.id}:${selectedRow.revision}`}
                          vault={active}
                          itemId={selectedRow.id}
                          current={selectedRow.data}
                          template={tplOf(selectedRow.templateId)}
                          bare
                          onRestore={async (d) => {
                            await restoreVersion(selectedRow.id, selectedRow.revision, d);
                          }}
                        />
                      ) : null
                    }
                  />
                )}
              </aside>
            </>
          )}
        </div>
      )}

      {copied && (
        <div role="status" className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 animate-pop-in">
          <Badge tone="ok">Password copied · clipboard clears in 30 s</Badge>
        </div>
      )}

      {editing && active && (
        <Modal side title={editing.id ? "Edit login" : editingTpl ? `New ${editingTpl.name}` : "New login"} description={editing.id ? `Saving keeps the current version in the history.` : "Encrypted in your browser before it is sent."} onClose={() => setEditing(null)}>
          <div className="space-y-5">
            <ItemForm
              data={editing.data}
              onChange={(d) => setEditing({ ...editing, data: d })}
              template={editingTpl}
              folderId={editing.folderId}
              onFolderChange={chooseFolder}
              folderOptions={folderOptions}
              rootAllowed={rootAllowed}
              folderLocked={editing.id ? "An item can only move to folders that use the same template." : editingTpl ? `Fields come from the template "${editingTpl.name}".` : undefined}
              onSubmit={() => void save()}
              onCancel={() => setEditing(null)}
            />
            {editing.id && <AttachmentsPanel vault={active} itemId={editing.id} ring={data.ring} write={writeKey(data, active, editing.startFolderId, editing.id)} />}
            {editing.id && (
              <HistoryPanel
                          ring={data.ring}
                vault={active}
                itemId={editing.id}
                current={data.items.get(editing.id)?.data ?? editing.data}
                template={editingTpl}
                onRestore={async (restored) => {
                  const rev = await restoreVersion(editing.id!, editing.revision, restored);
                  setEditing({ ...editing, data: restored, revision: rev });
                }}
              />
            )}
          </div>
        </Modal>
      )}

      {moving && active && (
        <Modal title={`Move "${moving.data.title}"`} description="An item can only go to a place that uses the same template." size="sm" onClose={() => setMoving(null)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const v = String(new FormData(e.currentTarget).get("folder") ?? "");
              void move(moving, v === "__root" ? null : v);
            }}
            className="space-y-4"
          >
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Folder</span>
              <select name="folder" defaultValue={moving.folderId ?? "__root"} className={inputClass}>
                {effectiveTemplateId(data.folders, active.templateId, null) === moving.templateId && !folderScopeOf(data, moving.folderId) && <option value="__root">Vault root</option>}
                {folderList(data.folders)
                  .filter(({ folder }) => effectiveTemplateId(data.folders, active.templateId, folder.id) === moving.templateId)
                  .filter(({ folder }) => (folderScopeOf(data, folder.id)?.id ?? null) === (folderScopeOf(data, moving.folderId)?.id ?? null))
                  .map(({ folder, depth }) => (
                    <option key={folder.id} value={folder.id}>
                      {"— ".repeat(depth)}
                      {folder.name}
                    </option>
                  ))}
              </select>
            </label>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setMoving(null)}>
                Cancel
              </Button>
              <Button type="submit">Move</Button>
            </div>
          </form>
        </Modal>
      )}

      {shareTarget && active && <ShareDialog vault={active} data={data} target={shareTarget} onClose={() => setShareTarget(null)} onChanged={() => sync(active)} />}

      {sharing && active && (
        <Modal title="Share this vault" description="People you add get their own copy of the vault key, sealed to their account." size="lg" onClose={() => setSharing(false)}>
          <SharePanel vault={active} bare />
        </Modal>
      )}
    </AppShell>
  );
}
