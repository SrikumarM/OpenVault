"use client";

import { encryptFolderNameWith, type OpenedVault } from "@pm/crypto";
import { clsx } from "clsx";
import { AlarmClock, Folder, FolderOpen, FolderPlus, Layers, LayoutTemplate, Pencil, Share2, Star, Tag, Trash2, Users } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useDialogs } from "@/components/dialogs";
import { MenuButton } from "@/components/menu-button";
import { Modal } from "@/components/modal";
import { Badge, Button, ErrorText, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { assignedTemplateId, choiceForAssigned, DefaultTemplateDialog, TemplateSelect, type PickerValue } from "@/components/template-select";
import { useLibraries } from "@/lib/libraries";
import { effectiveTemplateId, expiryState, folderList, folderNameKey, folderPath, subtreeIds, type FolderRow, type ItemRow, type TemplateRow, type VaultData } from "@/lib/items";

export type Selection = { kind: "all" } | { kind: "favorites" } | { kind: "expiring" } | { kind: "folder"; id: string } | { kind: "tag"; tag: string } | { kind: "bin" };

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");
const same = (a: Selection, b: Selection) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Create or rename a folder. The name is encrypted before it is sent. When creating, the folder can also get a
 * template for new items (`inherit` names what it follows otherwise).
 */
function FolderDialog({
  title,
  parentLabel,
  initial = "",
  inherit,
  onSave,
  onClose,
}: {
  title: string;
  parentLabel?: string;
  initial?: string;
  inherit?: string;
  onSave: (name: string, template: PickerValue) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [template, setTemplate] = useState<PickerValue>({ kind: "inherit" });
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get("name") ?? "").trim();
    if (!name) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(name, template);
      onClose();
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }
  return (
    <Modal title={title} size="sm" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        {parentLabel && (
          <p className="flex items-center gap-1.5 text-sm text-muted">
            <FolderOpen className="h-4 w-4" aria-hidden /> Inside <strong className="text-ink">{parentLabel}</strong>
          </p>
        )}
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">{initial ? "Folder name" : "New folder name"}</span>
          <input name="name" autoFocus required maxLength={100} defaultValue={initial} autoComplete="off" className={inputClass} />
        </label>
        {inherit && <TemplateSelect label="Template for new items" value={template} onChange={setTemplate} inherit={inherit} hint="Offered first when you add an item here. Any item can still use another template." />}
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            {initial ? "Rename" : "Create folder"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Left column of the vault: smart lists, the folder tree (with each folder's default template), tags, and the recycle bin. */
export function FoldersPanel({
  canManage = true,
  vault,
  folders,
  items,
  templates,
  selection,
  onSelect,
  onChanged,
  binCount,
  data,
  onShare,
}: {
  /** May the person create, rename, delete and give folders a default template? */
  canManage?: boolean;
  vault: OpenedVault;
  folders: Map<string, FolderRow>;
  items: Map<string, ItemRow>;
  templates: Map<string, TemplateRow>;
  selection: Selection;
  onSelect: (s: Selection) => void;
  onChanged: () => Promise<void>;
  /** How much is in the recycle bin; `null` hides the bin (no permission). */
  binCount: number | null;
  /** Keys and shares of the vault (folder names inside a shared folder use its key). */
  data: VaultData;
  /** Opens the share dialog for a folder; absent when the person may not share. */
  onShare?: (f: FolderRow) => void;
}) {
  const { confirm } = useDialogs();
  const libs = useLibraries();
  const [dialog, setDialog] = useState<{ kind: "new"; parent: FolderRow | null } | { kind: "rename"; folder: FolderRow } | { kind: "template"; folder: FolderRow } | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const all = [...items.values()];
  const count = (ids: Set<string>) => all.filter((i) => i.folderId && ids.has(i.folderId)).length;
  const tags = new Map<string, number>();
  for (const i of all) for (const t of i.data.tags ?? []) tags.set(t, (tags.get(t) ?? 0) + 1);

  async function run(f: () => Promise<unknown>) {
    setError(null);
    try {
      await f();
      await onChanged();
    } catch (e) {
      setError(msg(e));
    }
  }

  const create = async (name: string, parentId: string | null, template: PickerValue = { kind: "inherit" }) => {
    const id = crypto.randomUUID();
    const { key, kid } = folderNameKey(data, vault, id, parentId);
    await api("POST", `/vaults/${vault.id}/folders`, { id, parentId, nameCt: await encryptFolderNameWith(key, kid, id, 1, name) });
    if (template.kind !== "inherit") await api("PUT", `/folders/${id}/template`, { templateId: await assignedTemplateId(template, vault, data) });
    await onChanged();
  };
  /** "Same as the vault: Server", for the option that keeps following the parent. */
  const inheritLabel = (parentId: string | null) => {
    const t = effectiveTemplateId(folders, vault.templateId, parentId);
    const name = t ? (templates.get(t)?.def.name ?? "a template") : "Login";
    return `Same as ${parentId ? "the folder above" : "the vault"}: ${name}`;
  };
  const rename = async (f: FolderRow, name: string) => {
    const { key, kid } = folderNameKey(data, vault, f.id, f.parentId);
    await api("PUT", `/folders/${f.id}`, { baseRevision: f.revision, nameCt: await encryptFolderNameWith(key, kid, f.id, f.revision + 1, name) });
    await onChanged();
  };
  const remove = async (f: FolderRow) => {
    const ids = subtreeIds(folders, f.id);
    const n = count(ids);
    const ok = await confirm({
      title: `Move "${f.name}" to the recycle bin?`,
      message:
        n > 0 || ids.size > 1
          ? `The folder${ids.size > 1 ? `, its ${ids.size - 1} sub-folder(s)` : ""} and ${n} item(s) go to the recycle bin together. Restoring the folder brings them all back.`
          : "The folder is empty. You can restore it from the recycle bin.",
      confirmLabel: "Move to recycle bin",
      destructive: true,
    });
    if (!ok) return;
    void run(async () => {
      await api("DELETE", `/folders/${f.id}`, { baseRevision: f.revision, withContents: n > 0 || ids.size > 1 });
      if (selection.kind === "folder" && ids.has(selection.id)) onSelect({ kind: "all" });
    });
  };
  const soon = all.filter((i) => expiryState(i.data.expiresAt)).length;
  const fav = all.filter((i) => i.data.favorite).length;
  const smart: { sel: Selection; label: string; n: number; icon: typeof Layers }[] = [
    { sel: { kind: "all" }, label: "All items", n: all.length, icon: Layers },
    { sel: { kind: "favorites" }, label: "Favorites", n: fav, icon: Star },
    { sel: { kind: "expiring" }, label: "Expiring soon", n: soon, icon: AlarmClock },
  ];
  const row = (active: boolean) =>
    clsx("group flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] transition", active ? "bg-brand-soft font-semibold text-brand" : "text-ink hover:bg-raised");

  // Hide the children of collapsed folders.
  const visible = folderList(folders).filter(({ folder }) => {
    for (let p = folder.parentId, i = 0; p && i < 64; i++) {
      if (collapsed.has(p)) return false;
      p = folders.get(p)?.parentId ?? null;
    }
    return true;
  });
  const hasKids = (id: string) => [...folders.values()].some((f) => f.parentId === id);

  return (
    <nav aria-label="Browse items" className="flex h-full flex-col gap-4">
      <ul className="space-y-0.5">
        {smart.map(({ sel, label, n, icon: Icon }) => (
          <li key={label}>
            <button type="button" aria-current={same(selection, sel) ? "true" : undefined} onClick={() => onSelect(sel)} className={clsx(row(same(selection, sel)), "w-full text-left")}>
              <Icon className="h-4 w-4 shrink-0" aria-hidden />
              <span className="flex-1 truncate">{label}</span>
              <span className="rounded-full bg-raised px-1.5 text-[11px] font-semibold text-muted">{n}</span>
            </button>
          </li>
        ))}
      </ul>

      <div>
        <div className="mb-1 flex items-center justify-between px-2.5">
          <h3 className="text-[11px] font-semibold text-muted">Folders</h3>
          {canManage && (
            <button type="button" aria-label="New folder" title="New folder" onClick={() => setDialog({ kind: "new", parent: null })} className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-brand-soft hover:text-brand">
              <FolderPlus className="h-4 w-4" aria-hidden />
            </button>
          )}
        </div>
        <ErrorText error={error} />
        <ul className="space-y-0.5">
          {visible.map(({ folder: f, depth }) => {
            const sel: Selection = { kind: "folder", id: f.id };
            const own = f.templateId ? templates.get(f.templateId) : undefined;
            const active = same(selection, sel);
            const kids = hasKids(f.id);
            const isCollapsed = collapsed.has(f.id);
            return (
              <li key={f.id}>
                <div style={{ paddingLeft: depth * 14 }}>
                  <div className={row(active)}>
                    {kids ? (
                      <button
                        type="button"
                        aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${f.name}`}
                        aria-expanded={!isCollapsed}
                        onClick={() =>
                          setCollapsed((c) => {
                            const n = new Set(c);
                            if (n.has(f.id)) n.delete(f.id);
                            else n.add(f.id);
                            return n;
                          })
                        }
                        className="-ml-1 grid h-5 w-5 shrink-0 place-items-center rounded text-muted hover:text-brand"
                      >
                        <span className={clsx("inline-block text-[10px] transition", !isCollapsed && "rotate-90")} aria-hidden>
                          ▶
                        </span>
                      </button>
                    ) : (
                      <span className="-ml-1 w-5 shrink-0" aria-hidden />
                    )}
                    <button type="button" aria-label={f.name} aria-current={active ? "true" : undefined} onClick={() => onSelect(sel)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                      {active ? <FolderOpen className="h-4 w-4 shrink-0" aria-hidden /> : <Folder className="h-4 w-4 shrink-0 text-muted" aria-hidden />}
                      <span className="min-w-0">
                        <span className="block truncate">{f.name}</span>
                        {data.scopes.has(f.id) && (
                          <span title={`Shared with ${data.scopes.get(f.id)!.members.map((m) => m.email).join(", ") || "people"}`} className="flex items-center gap-1 text-[11px] font-normal text-brand">
                            <Users className="h-3 w-3" aria-hidden /> Shared
                          </span>
                        )}
                        {own && (
                          <span title={`New items here start as: ${own.def.name}`} className="flex items-center gap-1 truncate text-[11px] font-normal text-muted">
                            <LayoutTemplate className="h-3 w-3 shrink-0 text-brand" aria-hidden /> {own.def.name}
                          </span>
                        )}
                      </span>
                    </button>
                    <span className={clsx("text-[11px] font-semibold text-muted", canManage && "group-hover:hidden group-focus-within:hidden")}>{count(subtreeIds(folders, f.id))}</span>
                    {canManage && (
                      <MenuButton
                        label={`Actions for folder ${f.name}`}
                        className="hidden group-hover:block group-focus-within:block"
                        items={[
                          { label: "New subfolder", icon: FolderPlus, onSelect: () => setDialog({ kind: "new", parent: f }) },
                          { label: "Rename", icon: Pencil, onSelect: () => setDialog({ kind: "rename", folder: f }) },
                          { label: own ? `Template for new items (${own.def.name})…` : "Template for new items…", icon: LayoutTemplate, onSelect: () => setDialog({ kind: "template", folder: f }) },
                          ...(onShare ? [{ label: data.scopes.has(f.id) ? `Share folder (${data.scopes.get(f.id)!.members.length})` : "Share folder", icon: Share2, onSelect: () => onShare(f) }] : []),
                          { label: "Move to recycle bin", icon: Trash2, danger: true, onSelect: () => void remove(f) },
                        ]}
                      />
                    )}
                  </div>

                </div>
              </li>
            );
          })}
          {folders.size === 0 && <li className="px-2.5 text-xs text-muted">No folders yet. Folders keep items together and can suggest a template for new items.</li>}
        </ul>
      </div>

      {tags.size > 0 && (
        <div>
          <h3 className="mb-1.5 px-2.5 text-[11px] font-semibold text-muted">Tags</h3>
          <ul className="flex flex-wrap gap-1.5 px-2.5">
            {[...tags.entries()]
              .sort((a, b) => a[0].localeCompare(b[0]))
              .map(([t, n]) => {
                const sel: Selection = { kind: "tag", tag: t };
                return (
                  <li key={t}>
                    <button type="button" aria-pressed={same(selection, sel)} onClick={() => onSelect(same(selection, sel) ? { kind: "all" } : sel)}>
                      <Badge tone={same(selection, sel) ? "brand" : "neutral"}>
                        <Tag className="h-3 w-3" aria-hidden /> {t} <span className="opacity-60">{n}</span>
                      </Badge>
                    </button>
                  </li>
                );
              })}
          </ul>
        </div>
      )}

      {binCount !== null && (
        <div className="mt-auto border-t border-line pt-3">
          <button
            type="button"
            aria-current={selection.kind === "bin" ? "true" : undefined}
            onClick={() => onSelect({ kind: "bin" })}
            className={clsx(
              "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] transition",
              // Opening the bin is navigation, styled like any folder; red is kept for the actions that destroy.
              selection.kind === "bin" ? "bg-brand-soft font-semibold text-brand" : "text-ink hover:bg-raised",
            )}
          >
            <Trash2 className="h-4 w-4 shrink-0" aria-hidden />
            <span className="flex-1">Recycle bin</span>
            {binCount > 0 && <span className="rounded-full bg-raised px-1.5 text-[11px] font-semibold tabular-nums text-muted ring-1 ring-line">{binCount}</span>}
          </button>
        </div>
      )}

      {dialog?.kind === "new" && (
        <FolderDialog
          title={dialog.parent ? "New subfolder" : "New folder"}
          parentLabel={dialog.parent ? folderPath(folders, dialog.parent.id) : undefined}
          inherit={inheritLabel(dialog.parent?.id ?? null)}
          onSave={(name, template) => create(name, dialog.parent?.id ?? null, template)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "template" && (
        <DefaultTemplateDialog
          target={{ kind: "folder", id: dialog.folder.id, name: dialog.folder.name }}
          vault={vault}
          data={data}
          current={dialog.folder.templateId ? choiceForAssigned(dialog.folder.templateId, data, libs.find) : { kind: "inherit" }}
          inherit={inheritLabel(dialog.folder.parentId)}
          onClose={() => setDialog(null)}
          onSaved={onChanged}
        />
      )}
      {dialog?.kind === "rename" && <FolderDialog title="Rename folder" initial={dialog.folder.name} onSave={(name) => rename(dialog.folder, name)} onClose={() => setDialog(null)} />}
    </nav>
  );
}
