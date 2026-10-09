"use client";

import { createVault, encryptItem, type OpenedVault, type TemplateDef } from "@pm/crypto";
import { AlarmClock, Check, Copy, CopyPlus, ExternalLink, Eye, EyeOff, KeyRound, LayoutTemplate, Pencil, Plus, Search, SlidersHorizontal, Star, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { ResizeHandle, usePaneWidth } from "@/components/resize-handle";
import { Avatar, Badge, Button, Card, EmptyState, ErrorText, PageHeader, TabStrip, copySecret, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import {
  effectiveTemplateId,
  emptyItem,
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
import { TemplatesPanel } from "./templates-panel";
import { VaultSettingsPanel } from "./vault-settings";
import { TrashPanel } from "./trash";

interface Editing {
  id: string | null;
  revision: number;
  data: ItemData;
  folderId: string | null;
  templateId: string | null;
  /** The folder the item is in now (existing items only), to tell whether it is being moved. */
  startFolderId: string | null;
}

const noData = (): VaultData => ({ items: new Map(), folders: new Map(), templates: new Map() });
const defaultsFor = (tpl: TemplateDef | null): Record<string, string> => (tpl ? Object.fromEntries(tpl.fields.map((f) => [f.id, f.default ?? ""])) : {});
const iconBtn = "grid h-8 w-8 place-items-center rounded-lg border border-transparent text-muted transition hover:border-line hover:bg-brand-soft hover:text-brand disabled:pointer-events-none disabled:opacity-40";
const safeHref = (u: string): string | null => (/^https?:\/\//i.test(u) ? u : null);

/** The value "Copy" puts on the clipboard: the first password, else the first other secret. */
function primarySecret(row: ItemRow, tpl: TemplateDef | null): string {
  if (!tpl) return row.data.password;
  const f = tpl.fields.find((x) => x.kind === "password" && row.data.values?.[x.id]) ?? tpl.fields.find((x) => isSecret(x) && row.data.values?.[x.id]);
  return f ? (row.data.values?.[f.id] ?? "") : "";
}

export default function VaultPage() {
  const router = useRouter();
  const { status, account, vaults, email, adopt, reloadVaults, activeVault: active } = useSession();
  const [data, setData] = useState<VaultData>(noData);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [view, setView] = useState<"items" | "templates" | "bin" | "settings">("items");
  const [selection, setSelection] = useState<Selection>({ kind: "all" });
  const creatingFirst = useRef(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [foldersW, setFoldersW] = usePaneWidth("pm.pane.folders", 224, 160, 360);
  const [detailW, setDetailW] = usePaneWidth("pm.pane.detail", 320, 240, 480);
  // The search box in the top bar sends people here with ?q=
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("q");
    if (q) setFilter(q);
  }, []);
  // What the screen offers follows what the server says this person may do in this vault.
  const canCreate = useCan("vault.items.action.create");
  const canDuplicate = useCan("vault.items.action.duplicate");
  const canEdit = useCan("vault.items.action.edit");
  const canDelete = useCan("vault.items.action.delete");
  const canReveal = useCan("vault.items.action.view_decrypted");
  const canCopy = useCan("vault.items.action.copy");
  const canShare = useCan("vault.items.action.share");
  const canFolders = useCan("vault.items.action.folders");
  const canTemplates = useCan("vault.templates");
  const canBin = useCan("vault.trash");
  const canSettings = useCan("vault.settings");

  useEffect(() => {
    if (status === "anonymous") router.replace("/login");
    if (status === "locked") router.replace("/login");
  }, [status, router]);

  // First visit: create the personal vault.
  useEffect(() => {
    if (status !== "unlocked" || !account) return;
    if (vaults.length === 0) {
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
    if (mine === syncSeq.current) setData(loaded);
  }, []);

  const shownVault = useRef<string | null>(null);
  useEffect(() => {
    setSelection({ kind: "all" });
    setEditing(null);
    if (shownVault.current !== (active?.id ?? null)) {
      shownVault.current = active?.id ?? null;
      setData(noData());
    }
    if (active) sync(active).catch(() => setError("Could not load items"));
  }, [active, sync]);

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
    const keyVersion = Math.max(...active.keys.keys());
    const vk = active.keys.get(keyVersion)!;
    setError(null);
    try {
      const payload: ItemData = { ...editing.data, title: editing.data.title.trim() };
      if (editing.id === null) {
        const id = crypto.randomUUID();
        const enc = await encryptItem(vk, keyVersion, id, 1, payload);
        await api("POST", `/vaults/${active.id}/items`, { id, type: editing.templateId ? "custom" : "login", folderId: editing.folderId, templateId: editing.templateId, ...enc });
      } else {
        const rev = editing.revision + 1;
        const enc = await encryptItem(vk, keyVersion, editing.id, rev, payload);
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
  async function restoreVersion(restored: ItemData) {
    if (!active || !editing || editing.id === null) return;
    const keyVersion = Math.max(...active.keys.keys());
    const rev = editing.revision + 1;
    const enc = await encryptItem(active.keys.get(keyVersion)!, keyVersion, editing.id, rev, restored);
    await api("PUT", `/items/${editing.id}`, { baseRevision: editing.revision, ...enc });
    setEditing({ ...editing, data: restored, revision: rev });
    await sync(active);
  }

  async function remove(row: ItemRow) {
    if (!active || !confirm(`Move "${row.data.title}" to the recycle bin? You can restore it from there.`)) return;
    try {
      await api("DELETE", `/items/${row.id}`, { baseRevision: row.revision });
      await sync(active);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Delete failed");
    }
  }

  async function duplicate(row: ItemRow) {
    if (!active) return;
    const keyVersion = Math.max(...active.keys.keys());
    const id = crypto.randomUUID();
    try {
      const enc = await encryptItem(active.keys.get(keyVersion)!, keyVersion, id, 1, { ...row.data, title: `${row.data.title} (copy)` });
      await api("POST", `/vaults/${active.id}/items`, { id, type: row.templateId ? "custom" : "login", folderId: row.folderId, templateId: row.templateId, ...enc });
      await sync(active);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not duplicate the item");
    }
  }

  async function toggleFavorite(row: ItemRow) {
    if (!active) return;
    const keyVersion = Math.max(...active.keys.keys());
    try {
      const enc = await encryptItem(active.keys.get(keyVersion)!, keyVersion, row.id, row.revision + 1, { ...row.data, favorite: !row.data.favorite });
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

  const tabs = (
    [
      ["items", "Logins", KeyRound, true],
      ["templates", "Templates", LayoutTemplate, canTemplates],
      ["bin", "Recycle bin", Trash2, canBin],
      ["settings", "Vault settings", SlidersHorizontal, canSettings],
    ] as const
  ).filter((t) => t[3]);
  const shownView = tabs.some((t) => t[0] === view) ? view : "items";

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

  const editingTpl = editing ? tplOf(editing.templateId) : null;
  const rootAllowed = !editing || editing.id === null || effectiveTemplateId(data.folders, active?.templateId, null) === editing.templateId;
  const folderOptions = folderList(data.folders)
    .filter(({ folder }) => !editing || editing.id === null || effectiveTemplateId(data.folders, active?.templateId, folder.id) === editing.templateId)
    .map(({ folder, depth }) => ({ id: folder.id, label: `${"— ".repeat(depth)}${folder.name}` }));

  return (
    <AppShell>
      <PageHeader
        title={active?.meta.name ?? "Vault"}
        subtitle={`${data.items.size} ${data.items.size === 1 ? "item" : "items"} · encrypted on this device`}
      />
      <ErrorText error={error} />

      {!editing && tabs.length > 1 && <TabStrip label="Sections" tabs={tabs.map(([k, l, I]) => [k, l, I] as const)} value={shownView} onChange={setView} />}

      {active && !editing && shownView === "items" && canShare && <SharePanel vault={active} />}

      {editing && active ? (
        <>
          <Card title={editing.id ? "Edit login" : editingTpl ? `New ${editingTpl.name}` : "New login"} icon={KeyRound}>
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
          </Card>
          {editing.id && <AttachmentsPanel vault={active} itemId={editing.id} />}
          {editing.id && (
            <HistoryPanel vault={active} itemId={editing.id} current={data.items.get(editing.id)?.data ?? editing.data} template={editingTpl} onRestore={restoreVersion} />
          )}
        </>
      ) : shownView === "bin" && active ? (
        <TrashPanel vault={active} folders={data.folders} templates={data.templates} vaultTemplateId={active.templateId ?? null} onChanged={() => void sync(active)} />
      ) : shownView === "settings" && active ? (
        <VaultSettingsPanel vault={active} itemCount={data.items.size} />
      ) : shownView === "templates" && active ? (
        <TemplatesPanel
          vault={active}
          templates={data.templates}
          items={data.items}
          folders={data.folders}
          onChanged={() => sync(active)}
          onVaultChanged={async () => {
            await reloadVaults();
          }}
        />
      ) : (
        <div
          className="overflow-hidden rounded-2xl border border-line bg-panel shadow-card lg:flex lg:h-[calc(100vh-14rem)] lg:min-h-[30rem]"
          style={{ ["--fw" as string]: `${foldersW}px`, ["--dw" as string]: `${detailW}px` }}
        >
          {active && (
            <aside aria-label="Folders" className="max-h-72 overflow-auto border-b border-line p-3 lg:max-h-none lg:w-[var(--fw)] lg:shrink-0 lg:border-b-0">
              <FoldersPanel canManage={canFolders} vault={active} folders={data.folders} items={data.items} templates={data.templates} selection={selection} onSelect={setSelection} onChanged={() => sync(active)} />
            </aside>
          )}
          <ResizeHandle label="Resize the folders pane" width={foldersW} onChange={setFoldersW} min={160} max={360} />
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex gap-2 border-b border-line p-3">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden />
                <input aria-label="Search" placeholder="Search" className={inputClass + " pl-9"} value={filter} onChange={(e) => setFilter(e.target.value)} />
              </div>
              {canCreate && (
                <Button icon={Plus} onClick={() => begin(selection.kind === "folder" ? selection.id : null)}>
                  New login
                </Button>
              )}
            </div>
            <p className="border-b border-line bg-raised/50 px-4 py-1.5 text-xs text-muted">
              {rows.length} {rows.length === 1 ? "item" : "items"}
            </p>

            <div className="min-h-0 flex-1 overflow-auto">
              {rows.length === 0 ? (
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
                      <li key={r.id} onClick={() => setSelectedId(r.id)} className={`group cursor-pointer px-4 py-2.5 transition ${on ? "bg-brand-soft" : "hover:bg-raised"}`}>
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
                                  className={`grid h-6 w-6 shrink-0 place-items-center rounded-md transition ${r.data.favorite ? "text-warn" : "text-muted/50 hover:text-warn"}`}
                                >
                                  <Star className={`h-3.5 w-3.5 ${r.data.favorite ? "fill-current" : ""}`} aria-hidden />
                                </button>
                              </p>
                              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
                                {sub && <span className="truncate">{sub}</span>}
                                {tpl && <Badge tone="info">{tpl.name}</Badge>}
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
                          <div onClick={stop} className={`flex shrink-0 gap-0.5 transition ${on ? "" : "lg:opacity-40"} group-hover:opacity-100 group-focus-within:opacity-100`}>
                            {link && (
                              <a href={link} target="_blank" rel="noopener noreferrer" aria-label={`Open the website of ${r.data.title}`} title="Open website" className={iconBtn}>
                                <ExternalLink className="h-4 w-4" aria-hidden />
                              </a>
                            )}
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
                              <button
                                type="button"
                                aria-label="Edit"
                                title="Edit"
                                onClick={() => setEditing({ id: r.id, revision: r.revision, data: { ...emptyItem, ...r.data }, folderId: r.folderId, templateId: r.templateId, startFolderId: r.folderId })}
                                className={iconBtn}
                              >
                                <Pencil className="h-4 w-4" aria-hidden />
                              </button>
                            )}
                            {canDuplicate && (
                              <button type="button" aria-label="Duplicate" title="Duplicate" onClick={() => void duplicate(r)} className={iconBtn}>
                                <CopyPlus className="h-4 w-4" aria-hidden />
                              </button>
                            )}
                            {canDelete && (
                              <button type="button" aria-label="Delete" title="Move to the recycle bin" onClick={() => void remove(r)} className={iconBtn + " hover:!bg-danger-soft hover:!text-danger"}>
                                <Trash2 className="h-4 w-4" aria-hidden />
                              </button>
                            )}
                          </div>
                        </div>
                        {canReveal && revealed === r.id &&
                          (tpl ? (
                            <dl onClick={stop} className="mt-3 animate-pop-in space-y-1.5 rounded-lg bg-raised px-3 py-2 text-sm">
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
                            <code onClick={stop} className="mt-3 block animate-pop-in break-all rounded-lg bg-raised px-3 py-2 font-mono text-sm">
                              {r.data.password}
                            </code>
                          ))}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            {copied && (
              <div role="status" className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 animate-pop-in">
                <Badge tone="ok">Password copied · clipboard clears in 30 s</Badge>
              </div>
            )}
          </div>
          <ResizeHandle label="Resize the details pane" width={detailW} onChange={setDetailW} dir={-1} min={240} max={480} />
          <aside aria-label="Item details" className="hidden overflow-auto border-l border-line bg-panel xl:block xl:w-[var(--dw)] xl:shrink-0">
            <ItemDetail
              row={selectedId ? (data.items.get(selectedId) ?? null) : null}
              template={selectedId ? tplOf(data.items.get(selectedId)?.templateId ?? null) : null}
              folders={data.folders}
              canReveal={canReveal}
              canCopy={canCopy}
              onClose={() => setSelectedId(null)}
            />
          </aside>
        </div>
      )}
    </AppShell>
  );
}
