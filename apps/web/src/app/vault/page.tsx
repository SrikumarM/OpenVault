"use client";

import { EntityIcon } from "@/components/entity-icon";
import { encryptItemWith, encryptScopeTemplate, scopeKid, type OpenedVault, type TemplateDef } from "@pm/crypto";
import { clsx } from "clsx";
import {
  AlarmClock,
  ArrowLeft,
  ArrowRightLeft,
  Check,
  ChevronDown,
  Copy,
  CopyPlus,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  LayoutTemplate,
  Lock,
  Palette,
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
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { CreateVaultButton } from "@/components/vault-nav";
import { useDialogs } from "@/components/dialogs";
import { MenuButton } from "@/components/menu-button";
import { Modal } from "@/components/modal";
import { ResizeHandle, usePaneWidth } from "@/components/resize-handle";
import { Badge, Button, EmptyState, ErrorText, copySecret, inputClass } from "@/components/ui";
import { DeleteVaultDialog, MoveToVaultDialog, VaultDetailsDialog } from "@/components/vault-dialogs";
import { choiceForAssigned, DefaultTemplateDialog, TemplateSelect } from "@/components/template-select";
import { tint, vaultColor } from "@/components/vault-edge";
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
  toLoginRecord,
  type ItemData,
  type ItemRow,
  type VaultData,
} from "@/lib/items";
import { choiceDef, resolveDefault, templateIdInVault, useLibraries, type TemplateChoice } from "@/lib/libraries";
import { useCan } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { AttachmentsPanel } from "./attachments";
import { FoldersPanel, type Selection } from "./folders-panel";
import { HistoryPanel } from "./history";
import { ItemDetail } from "./item-detail";
import { ItemForm } from "./item-form";
import { SharePanel } from "./share";
import { ShareDialog, type ShareTarget } from "./share-dialog";
import { TrashPanel } from "./trash";
import { useBranding } from "@/lib/branding";

interface Editing {
  id: string | null;
  revision: number;
  data: ItemData;
  folderId: string | null;
  /** Existing items: the vault's copy they use. New items: what they are made from (made into a copy on save). */
  templateId: string | null;
  choice: TemplateChoice;
  /** The folder the item is in now (existing items only), to tell whether it is being moved. */
  startFolderId: string | null;
}

type View = "items" | "settings";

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
  const { status, account, vaults, email, adopt, reloadVaults, activeVault: active, lock } = useSession();
  const libs = useLibraries();
  const [data, setData] = useState<VaultData>(noData);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [view, setView] = useState<View>("items");
  const [sharing, setSharing] = useState(false);
  const [moving, setMoving] = useState<ItemRow | null>(null);
  const [relocating, setRelocating] = useState<ItemRow | null>(null);
  const [vaultDialog, setVaultDialog] = useState<"details" | "delete" | "template" | null>(null);
  const [shareTarget, setShareTarget] = useState<ShareTarget | null>(null);
  const [selection, setSelection] = useState<Selection>({ kind: "all" });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [binCount, setBinCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [foldersW, setFoldersW] = usePaneWidth("pm.pane.folders", 236, 180, 360);
  const [detailW, setDetailW] = usePaneWidth("pm.pane.detail", 340, 260, 480);

  // What the screen offers follows what the server says this person may do in this vault.
  const canCreate = useCan("vault.items.action.create");
  const canDuplicate = useCan("vault.items.action.duplicate");
  const canEdit = useCan("vault.items.action.edit");
  const canDelete = useCan("vault.items.action.delete");
  const canReveal = useCan("vault.items.action.view_decrypted");
  const canCopy = useCan("vault.items.action.copy");
  const clearSeconds = useBranding().clipboardSeconds;
  const canHistory = useCan("vault.items.action.history");
  const canShare = useCan("vault.items.action.share");
  const canFolders = useCan("vault.items.action.folders");
  const canBin = useCan("vault.trash");
  const canSettings = useCan("vault.settings");

  // Links from elsewhere: the top search (?q=) and deep links (?view=settings opens the vault's details, ?view=share).
  const asked = useRef<string | null>(null);
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    if (p.get("q")) setFilter(p.get("q")!);
    asked.current = p.get("view");
  }, []);
  useEffect(() => {
    const want = asked.current;
    if (!want) return;
    // Vault settings used to be a page of its own: its name, colour and icon are in the vault's details now.
    if (want === "settings" && active && active.owner !== false) setVaultDialog("details");
    else if (want === "share" && canShare) setSharing(true);
    else return;
    asked.current = null;
  }, [active, canShare]);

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

  /** The template offered first where a new item goes: the folder's default, else the vault's, else the login form. */
  const defaultChoice = (folderId: string | null): TemplateChoice => resolveDefault(active ? effectiveTemplateId(data.folders, active.templateId, folderId) : null, data, libs);

  function begin(folderId: string | null, choice: TemplateChoice = defaultChoice(folderId)) {
    if (!active) return;
    const def = choiceDef(choice, data);
    setEditing({ id: null, revision: 0, data: { ...emptyItem, values: defaultsFor(def) }, folderId, templateId: choice.kind === "vault" ? choice.id : null, choice, startFolderId: null });
  }
  const beginRef = useRef(begin);
  beginRef.current = begin;
  useEffect(() => {
    const go = () => beginRef.current(null);
    window.addEventListener("pm:begin-new", go);
    return () => window.removeEventListener("pm:begin-new", go);
  }, []);
  const edit = (r: ItemRow) =>
    setEditing({ id: r.id, revision: r.revision, data: { ...emptyItem, ...r.data }, folderId: r.folderId, templateId: r.templateId, choice: r.templateId ? { kind: "vault", id: r.templateId } : { kind: "login" }, startFolderId: r.folderId });

  /** The folder no longer decides the fields: an item keeps the template it was started with wherever it goes. */
  function chooseFolder(folderId: string | null) {
    if (!editing) return;
    setEditing({ ...editing, folderId });
  }

  async function save() {
    if (!active || !editing) return;
    setError(null);
    try {
      const payload: ItemData = { ...editing.data, title: editing.data.title.trim() };
      if (editing.id === null) {
        const id = crypto.randomUUID();
        // A library template is used through a copy kept in this vault (made now, once per template revision).
        const templateId = await templateIdInVault(editing.choice, active, data);
        const { key, kid } = writeKey(data, active, editing.folderId);
        const enc = await encryptItemWith(key, kid, id, 1, payload);
        await api("POST", `/vaults/${active.id}/items`, { id, type: templateId ? "custom" : "login", folderId: editing.folderId, templateId, ...enc });
        await shareTemplateCopy(editing.folderId, templateId);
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

  /** People a folder is shared with cannot open the vault's templates, so they get their own copy of an item's one. */
  async function shareTemplateCopy(folderId: string | null, templateId: string | null) {
    const share = folderScopeOf(data, folderId);
    const tpl = templateId ? data.templates.get(templateId) : undefined;
    if (share && tpl && data.ring.has(scopeKid(share.id, share.keyVersion))) {
      await api("PUT", `/scopes/${share.id}/templates`, { templateId: tpl.id, definitionCt: await encryptScopeTemplate(data.ring.get(scopeKid(share.id, share.keyVersion))!, share.id, share.keyVersion, tpl.id, tpl.def) });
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
      await shareTemplateCopy(row.folderId, row.templateId);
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
  /** A username is not secret: copied as is, without clearing the clipboard later. */
  async function copyText(r: ItemRow, what: "user", text: string) {
    await navigator.clipboard.writeText(text);
    const mark = `${r.id}:${what}`;
    setCopied(mark);
    setTimeout(() => setCopied((c) => (c === mark ? null : c)), 2500);
  }

  if (status !== "unlocked") return null;

  // Nothing is created for you: a first vault is a choice, made here (vaults shared with you count as well).
  if (vaults.length === 0) {
    return (
      <AppShell>
        <section aria-labelledby="first-vault" className="surface relative overflow-hidden px-6 py-14 text-center sm:px-10">
          <span aria-hidden className="pointer-events-none absolute -right-16 -top-16 h-56 w-56 rounded-full bg-brand/10 blur-3xl" />
          <span className="mx-auto mb-5 grid h-14 w-14 place-items-center rounded-2xl bg-brand text-on-brand shadow-card">
            <VaultIcon className="h-6 w-6" aria-hidden />
          </span>
          <h1 id="first-vault" className="text-[28px] font-extrabold leading-tight">
            Create your first vault
          </h1>
          <p className="mx-auto mt-2 max-w-md text-sm text-muted">
            A vault keeps logins, keys and notes together under its own key. Make one for yourself, and more later for a team, a project or family. You can
            share a whole vault, or single folders and items from inside it.
          </p>
          <CreateVaultButton className="mt-6" />
          <p className="mt-4 text-xs text-muted">Vaults other people share with you appear here and in the sidebar.</p>
        </section>
      </AppShell>
    );
  }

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

  const editingTpl = editing ? choiceDef(editing.choice, data) : null;
  const rootAllowed = !editing || editing.id === null || !folderScopeOf(data, editing.startFolderId);
  const sameShare = (folderId: string | null) => !editing || editing.id === null || (folderScopeOf(data, folderId)?.id ?? null) === (folderScopeOf(data, editing.startFolderId)?.id ?? null);
  const folderOptions = folderList(data.folders)
    .filter(({ folder }) => sameShare(folder.id))
    .map(({ folder, depth }) => ({ id: folder.id, label: `${"— ".repeat(depth)}${folder.name}` }));
  const selectedRow = selectedId ? (data.items.get(selectedId) ?? null) : null;
  const members = active?.members ?? 1;

  const owner = active?.owner !== false;
  const edge = active ? tint(vaultColor(active)) : undefined;
  const others = vaults.filter((v) => v.id !== active?.id);

  // "New": the template offered first here, then your templates and the organization's, then the login form.
  const here = selection.kind === "folder" ? selection.id : null;
  const firstChoice = active ? defaultChoice(here) : ({ kind: "login" } as TemplateChoice);
  const firstDef = choiceDef(firstChoice, data);
  const fieldsHint = (def: TemplateDef) => def.fields.slice(0, 3).map((f) => f.label).join(", ");
  const newItems = [
    ...(firstChoice.kind !== "login" && firstDef ? [{ id: "default", section: "Default here", label: firstDef.name, hint: fieldsHint(firstDef), icon: LayoutTemplate, onSelect: () => begin(here, firstChoice) }] : []),
    { id: "login", section: firstChoice.kind !== "login" ? "Other" : undefined, label: "Login", hint: "Username, password, website", icon: KeyRound, onSelect: () => begin(here, { kind: "login" }) },
    ...libs.templates.map((t, i) => ({
      id: `${t.libraryId}:${t.id}`,
      section: i === 0 || libs.templates[i - 1]!.scope !== t.scope ? (t.scope === "builtin" ? "Built-in" : t.scope === "personal" ? "My templates" : "Organization") : undefined,
      label: t.def.name,
      hint: fieldsHint(t.def),
      icon: LayoutTemplate,
      onSelect: () => begin(here, { kind: "library", template: t }),
    })),
    { id: "manage", section: " ", label: "Manage templates…", icon: SlidersHorizontal, onSelect: () => router.push("/templates") },
  ];

  return (
    <AppShell>
      <header className="flex flex-wrap items-center gap-3">
        <Link
          href="/vaults"
          aria-label="Back to all vaults"
          title="All vaults"
          className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-panel text-muted shadow-card ring-1 ring-line/70 transition hover:text-ink hover:ring-brand/40"
        >
          <ArrowLeft className="h-[18px] w-[18px]" aria-hidden />
        </Link>
        <span aria-hidden className="h-12 w-1 shrink-0 rounded-full" style={{ background: edge }} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <h1 className="truncate text-[28px] font-extrabold leading-tight">{active?.meta.name ?? "Vault"}</h1>
            {active && (
              <MenuButton
                label={`Vault actions for ${active.meta.name}`}
                items={[
                  ...(canShare ? [{ label: members > 1 ? `Share vault (${members - 1})` : "Share vault", icon: Share2, onSelect: () => setSharing(true) }] : []),
                  ...(owner ? [{ label: "Edit name, colour and icon", icon: Palette, onSelect: () => setVaultDialog("details") }] : []),
                  ...(canSettings
                    ? [{ label: active.templateId && data.templates.get(active.templateId) ? `Template for new items (${data.templates.get(active.templateId)!.def.name})…` : "Template for new items…", icon: LayoutTemplate, onSelect: () => setVaultDialog("template") }]
                    : []),
                  { label: "Lock", icon: Lock, onSelect: lock },
                  ...(owner ? [{ label: "Delete vault", icon: Trash2, danger: true, onSelect: () => setVaultDialog("delete") }] : []),
                ]}
              />
            )}
          </div>
          <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
            <Badge tone={active?.owner === false ? "info" : "brand"}>{active?.owner === false ? "Shared with you" : "Owner"}</Badge>
            <Badge tone="neutral">
              <Users className="h-3 w-3" aria-hidden /> {members} {members === 1 ? "person" : "people"}
            </Badge>
            <span>
              {data.items.size} {data.items.size === 1 ? "item" : "items"}, encrypted on this device
            </span>
            {active?.meta.description && <span className="truncate">{active.meta.description}</span>}
          </p>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          {canShare && (
            <Button variant="ghost" icon={Share2} onClick={() => setSharing(true)}>
              Share
            </Button>
          )}
          {canCreate && view === "items" && selection.kind !== "bin" && (
            <div className="inline-flex">
              <Button icon={Plus} className="rounded-r-none" onClick={() => begin(here)}>
                {firstChoice.kind === "login" || !firstDef ? "New login" : `New ${firstDef.name}`}
              </Button>
              <MenuButton
                label="New item from a template"
                items={newItems}
                trigger={<ChevronDown className="h-4 w-4" aria-hidden />}
                triggerClassName="grid h-full min-h-9 w-9 place-items-center rounded-r-lg border-l border-on-brand/25 bg-brand text-on-brand transition hover:bg-brand-2"
              />
            </div>
          )}
        </div>
      </header>
      <ErrorText error={error} />

      {(
        <div
          className="overflow-hidden surface lg:flex lg:h-[calc(100vh-12.5rem)] lg:min-h-[32rem]"
          style={{ ["--fw" as string]: `${foldersW}px`, ["--dw" as string]: `${detailW}px` }}
        >
          {active && (
            <aside aria-label="Folders" style={{ boxShadow: `inset 4px 0 0 ${edge}` }} className="max-h-80 overflow-auto border-b border-line bg-raised/50 p-3 pl-4 lg:max-h-none lg:w-[var(--fw)] lg:shrink-0 lg:border-b-0">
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
                  <Trash2 className="h-4 w-4 text-muted" aria-hidden /> Recycle bin
                </h2>
                <p className="text-xs text-muted">Deleted items and folders of this vault. Restore them, or erase them for good.</p>
              </div>
              <TrashPanel vault={active} data={data} onChanged={() => void reload(active)} />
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
                    <ul className="space-y-0.5 p-2">
                      {rows.map((r) => {
                        const tpl = tplOf(r.templateId);
                        const secret = primarySecret(r, tpl);
                        const link = safeHref(linkOf(r, tpl));
                        const exp = expiryState(r.data.expiresAt);
                        const sub = subtitleOf(r, tpl);
                        const user = toLoginRecord(r, tpl).username;
                        const on = selectedId === r.id;
                        const stop = (e: React.SyntheticEvent) => e.stopPropagation();
                        return (
                          <li
                            key={r.id}
                            onClick={() => setSelectedId(r.id)}
                            className={clsx("group relative cursor-pointer rounded-xl px-3 py-2.5 transition", on ? "bg-brand-soft ring-1 ring-brand/20" : "hover:bg-raised")}
                          >
                            <div className="flex items-center gap-3">
                              <div className="flex min-w-0 flex-1 items-center gap-3">
                                <EntityIcon icon={r.data.icon} name={r.data.title} size="sm" />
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
                              {/* copying is what people come for: username and password, always shown (not only on hover) */}
                              {canCopy && (
                                <div onClick={stop} className="flex shrink-0 items-center rounded-lg bg-panel ring-1 ring-line" role="group" aria-label={`Copy from ${r.data.title}`}>
                                  <button
                                    type="button"
                                    onClick={() => void copyText(r, "user", user)}
                                    aria-label={`Copy the username of ${r.data.title}`}
                                    title={user ? `Copy username (${user})` : "No username"}
                                    disabled={!user}
                                    className="grid h-8 w-8 place-items-center rounded-l-lg text-muted transition hover:bg-brand-soft hover:text-brand disabled:pointer-events-none disabled:opacity-35"
                                  >
                                    {copied === `${r.id}:user` ? <Check className="h-4 w-4 text-ok" aria-hidden /> : <UserRound className="h-4 w-4" aria-hidden />}
                                  </button>
                                  <span aria-hidden className="h-4 w-px bg-line" />
                                  <button
                                    type="button"
                                    onClick={() => void copy(r, secret)}
                                    aria-label={`Copy the password of ${r.data.title}`}
                                    title="Copy password"
                                    disabled={!secret}
                                    className="grid h-8 w-8 place-items-center rounded-r-lg text-brand transition hover:bg-brand-soft disabled:pointer-events-none disabled:opacity-35"
                                  >
                                    {copied === r.id ? <Check className="h-4 w-4 text-ok" aria-hidden /> : <KeyRound className="h-4 w-4" aria-hidden />}
                                  </button>
                                </div>
                              )}
                              <div onClick={stop} className={clsx("flex shrink-0 items-center gap-0.5 transition group-hover:opacity-100 group-focus-within:opacity-100", !on && "lg:opacity-40")}>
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
                                    ...(link ? [{ label: "Open website", icon: ExternalLink, onSelect: () => window.open(link, "_blank", "noopener,noreferrer") }] : []),
                                    ...(canShare ? [{ label: data.scopes.has(r.id) ? `Share item (${data.scopes.get(r.id)!.members.length})` : "Share item", icon: Share2, onSelect: () => setShareTarget({ scopeType: "ITEM", scopeId: r.id, name: r.data.title }) }] : []),
                                    ...(canDuplicate ? [{ label: "Duplicate", icon: CopyPlus, onSelect: () => void duplicate(r) }] : []),
                                    ...(canEdit ? [{ label: "Move to folder…", icon: FolderInput, onSelect: () => setMoving(r) }] : []),
                                    ...(canDelete && others.length > 0 && !data.scopes.has(r.id) && !folderScopeOf(data, r.folderId) ? [{ label: "Move to another vault…", icon: ArrowRightLeft, onSelect: () => setRelocating(r) }] : []),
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
          <Badge tone="ok">{clearSeconds > 0 ? `Password copied · clipboard clears in ${clearSeconds} s` : "Password copied"}</Badge>
        </div>
      )}

      {editing && active && (
        <Modal
          side
          title={editing.id ? (editingTpl ? `Edit ${editingTpl.name}` : "Edit login") : editingTpl ? `New ${editingTpl.name}` : "New login"}
          description={editing.id ? `Saving keeps the current version in the history.` : "Encrypted in your browser before it is sent."}
          onClose={() => setEditing(null)}
        >
          <div className="space-y-5">
            <ItemForm
              data={editing.data}
              onChange={(d) => setEditing({ ...editing, data: d })}
              template={editingTpl}
              folderId={editing.folderId}
              onFolderChange={chooseFolder}
              folderOptions={folderOptions}
              rootAllowed={rootAllowed}
              folderLocked={editing.id && folderScopeOf(data, editing.startFolderId) ? "Items in a shared folder stay inside it." : undefined}
              header={
                editing.id === null ? (
                  // A new item can use any template; switching starts the fields again (the title and notes stay).
                  <TemplateSelect
                    label="Template"
                    value={editing.choice}
                    data={data}
                    onChange={(v) => {
                      if (v.kind === "inherit") return;
                      const def = choiceDef(v, data);
                      setEditing({ ...editing, choice: v, templateId: v.kind === "vault" ? v.id : null, data: { ...editing.data, username: "", password: "", url: "", values: defaultsFor(def) } });
                    }}
                  />
                ) : editingTpl ? (
                  <p className="flex items-center gap-2 rounded-xl bg-raised px-3 py-2 text-xs text-muted">
                    <LayoutTemplate className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1">
                      Fields from the template <strong className="font-semibold text-ink">{editingTpl.name}</strong>. An item keeps its template.
                    </span>
                  </p>
                ) : undefined
              }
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
        <Modal title={`Move "${moving.data.title}"`} description="Items in a shared folder stay inside it." size="sm" onClose={() => setMoving(null)}>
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
                {!folderScopeOf(data, moving.folderId) && <option value="__root">Vault root</option>}
                {folderList(data.folders)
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

      {relocating && active && (
        <MoveToVaultDialog
          vault={active}
          data={data}
          row={relocating}
          onClose={() => setRelocating(null)}
          onMoved={async (to) => {
            const title = relocating.data.title;
            setRelocating(null);
            if (selectedId === relocating.id) setSelectedId(null);
            await reloadVaults();
            await sync(active);
            toast(`Moved "${title}" to ${to.meta.name}.`);
          }}
        />
      )}
      {vaultDialog === "details" && active && <VaultDetailsDialog vault={active} onClose={() => setVaultDialog(null)} />}
      {vaultDialog === "template" && active && (
        <DefaultTemplateDialog
          target={{ kind: "vault" }}
          vault={active}
          data={data}
          current={choiceForAssigned(active.templateId, data, libs.find)}
          onClose={() => setVaultDialog(null)}
          onSaved={async () => {
            await reloadVaults();
            await sync(active);
          }}
        />
      )}
      {vaultDialog === "delete" && active && <DeleteVaultDialog vault={active} onClose={() => setVaultDialog(null)} onDeleted={() => toast(`Deleted the vault "${active.meta.name}".`)} />}

      {shareTarget && active && <ShareDialog vault={active} data={data} target={shareTarget} onClose={() => setShareTarget(null)} onChanged={() => sync(active)} />}

      {sharing && active && (
        <Modal title="Share this vault" description="People you add get their own copy of the vault key, sealed to their account." size="lg" onClose={() => setSharing(false)}>
          <SharePanel vault={active} bare />
        </Modal>
      )}
    </AppShell>
  );
}
