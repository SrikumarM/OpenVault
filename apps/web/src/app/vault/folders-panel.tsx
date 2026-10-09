"use client";

import { encryptFolderName, type OpenedVault } from "@pm/crypto";
import { clsx } from "clsx";
import { AlarmClock, Folder, FolderPlus, Layers, LayoutTemplate, Pencil, Star, Tag, Trash2 } from "lucide-react";
import { useState } from "react";
import { Badge, ErrorText, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { expiryState, folderList, subtreeIds, type FolderRow, type ItemRow, type TemplateRow } from "@/lib/items";

export type Selection = { kind: "all" } | { kind: "favorites" } | { kind: "expiring" } | { kind: "folder"; id: string } | { kind: "tag"; tag: string };

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");

/** One small text box that saves on Enter and closes on Escape. */
function NameBox({ label, initial = "", onSave, onClose }: { label: string; initial?: string; onSave: (name: string) => Promise<void>; onClose: () => void }) {
  const [v, setV] = useState(initial);
  return (
    <input
      autoFocus
      aria-label={label}
      className={inputClass + " !py-1 text-xs"}
      value={v}
      maxLength={100}
      onChange={(e) => setV(e.target.value)}
      onBlur={onClose}
      onKeyDown={async (e) => {
        if (e.key === "Escape") onClose();
        if (e.key === "Enter" && v.trim()) {
          e.preventDefault();
          await onSave(v.trim());
          onClose();
        }
      }}
    />
  );
}

/** Left column of the vault page: smart lists, the folder tree (with each folder's template), and tags. */
export function FoldersPanel({
  canManage = true,
  vault,
  folders,
  items,
  templates,
  selection,
  onSelect,
  onChanged,
}: {
  /** May the person create, rename, delete and give folders a template? */
  canManage?: boolean;
  vault: OpenedVault;
  folders: Map<string, FolderRow>;
  items: Map<string, ItemRow>;
  templates: Map<string, TemplateRow>;
  selection: Selection;
  onSelect: (s: Selection) => void;
  onChanged: () => Promise<void>;
}) {
  const [adding, setAdding] = useState<string | "root" | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const all = [...items.values()];
  const count = (ids: Set<string>) => all.filter((i) => i.folderId && ids.has(i.folderId)).length;
  const tags = new Map<string, number>();
  for (const i of all) for (const t of i.data.tags ?? []) tags.set(t, (tags.get(t) ?? 0) + 1);
  const keyVersion = Math.max(...vault.keys.keys());

  async function run(f: () => Promise<unknown>) {
    setError(null);
    try {
      await f();
      await onChanged();
    } catch (e) {
      setError(msg(e));
    }
  }

  const create = (name: string, parentId: string | null) =>
    run(async () => {
      const id = crypto.randomUUID();
      await api("POST", `/vaults/${vault.id}/folders`, { id, parentId, nameCt: await encryptFolderName(vault.keys.get(keyVersion)!, keyVersion, id, 1, name) });
    });
  const rename = (f: FolderRow, name: string) =>
    run(async () => {
      await api("PUT", `/folders/${f.id}`, { baseRevision: f.revision, nameCt: await encryptFolderName(vault.keys.get(keyVersion)!, keyVersion, f.id, f.revision + 1, name) });
    });
  const remove = (f: FolderRow) => {
    const ids = subtreeIds(folders, f.id);
    const n = count(ids);
    const text =
      n > 0 || ids.size > 1
        ? `Move the folder "${f.name}"${ids.size > 1 ? `, its ${ids.size - 1} sub-folder(s)` : ""} and ${n} item(s) to the recycle bin?`
        : `Move the empty folder "${f.name}" to the recycle bin?`;
    if (!confirm(text)) return;
    void run(async () => {
      await api("DELETE", `/folders/${f.id}`, { baseRevision: f.revision, withContents: n > 0 || ids.size > 1 });
      if (selection.kind === "folder" && ids.has(selection.id)) onSelect({ kind: "all" });
    });
  };
  const assign = (f: FolderRow, templateId: string) => run(() => api("PUT", `/folders/${f.id}/template`, { templateId: templateId || null }));

  const soon = all.filter((i) => expiryState(i.data.expiresAt)).length;
  const fav = all.filter((i) => i.data.favorite).length;
  const smart: { sel: Selection; label: string; n: number; icon: typeof Layers }[] = [
    { sel: { kind: "all" }, label: "All items", n: all.length, icon: Layers },
    { sel: { kind: "favorites" }, label: "Favorites", n: fav, icon: Star },
    { sel: { kind: "expiring" }, label: "Expiring soon", n: soon, icon: AlarmClock },
  ];
  const same = (a: Selection, b: Selection) => JSON.stringify(a) === JSON.stringify(b);
  const row = (active: boolean) =>
    clsx("group flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm transition", active ? "bg-brand-soft font-semibold text-brand" : "text-ink hover:bg-brand-soft/60");

  return (
    <nav aria-label="Browse items" className="space-y-4">
      <ul className="space-y-0.5">
        {smart.map(({ sel, label, n, icon: Icon }) => (
          <li key={label}>
            <button type="button" aria-current={same(selection, sel) ? "true" : undefined} onClick={() => onSelect(sel)} className={clsx(row(same(selection, sel)), "w-full text-left")}>
              <Icon className="h-4 w-4 shrink-0" aria-hidden />
              <span className="flex-1 truncate">{label}</span>
              <span className="text-xs text-muted">{n}</span>
            </button>
          </li>
        ))}
      </ul>

      <div>
        <div className="mb-1 flex items-center justify-between px-2.5">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Folders</h3>
          {canManage && <button type="button" aria-label="New folder" onClick={() => setAdding("root")} className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-brand-soft hover:text-brand">
            <FolderPlus className="h-4 w-4" aria-hidden />
          </button>}
        </div>
        <ErrorText error={error} />
        <ul className="space-y-0.5">
          {adding === "root" && (
            <li className="px-2.5">
              <NameBox label="New folder name" onSave={(n) => create(n, null)} onClose={() => setAdding(null)} />
            </li>
          )}
          {folderList(folders).map(({ folder: f, depth }) => {
            const sel: Selection = { kind: "folder", id: f.id };
            const own = f.templateId ? templates.get(f.templateId) : undefined;
            return (
              <li key={f.id}>
                <div style={{ paddingLeft: depth * 12 }}>
                  {renaming === f.id ? (
                    <div className="px-2.5">
                      <NameBox label={`Rename folder ${f.name}`} initial={f.name} onSave={(n) => rename(f, n)} onClose={() => setRenaming(null)} />
                    </div>
                  ) : (
                    <div className={row(same(selection, sel))}>
                      <button type="button" aria-label={f.name} aria-current={same(selection, sel) ? "true" : undefined} onClick={() => onSelect(sel)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                        <Folder className="h-4 w-4 shrink-0" aria-hidden />
                        <span className="truncate">{f.name}</span>
                        {own && (
                          <span title={`Template: ${own.def.name}`} className="shrink-0 text-brand">
                            <LayoutTemplate className="h-3.5 w-3.5" aria-hidden />
                          </span>
                        )}
                      </button>
                      <span className={canManage ? "text-xs text-muted group-hover:hidden group-focus-within:hidden" : "text-xs text-muted"}>{count(subtreeIds(folders, f.id))}</span>
                      <span className={canManage ? "hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex" : "hidden"}>
                        <button type="button" aria-label={`New folder in ${f.name}`} onClick={() => setAdding(f.id)} className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-panel hover:text-brand">
                          <FolderPlus className="h-3.5 w-3.5" aria-hidden />
                        </button>
                        <button type="button" aria-label={`Rename folder ${f.name}`} onClick={() => setRenaming(f.id)} className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-panel hover:text-brand">
                          <Pencil className="h-3.5 w-3.5" aria-hidden />
                        </button>
                        <button type="button" aria-label={`Delete folder ${f.name}`} onClick={() => remove(f)} className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-panel hover:text-danger">
                          <Trash2 className="h-3.5 w-3.5" aria-hidden />
                        </button>
                      </span>
                    </div>
                  )}
                  {canManage && selection.kind === "folder" && selection.id === f.id && (
                    <label className="mt-1 flex items-center gap-1.5 px-2.5 pb-1 text-xs text-muted">
                      <LayoutTemplate className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      <span className="sr-only">Template of folder {f.name}</span>
                      <select
                        aria-label={`Template of folder ${f.name}`}
                        value={f.templateId ?? ""}
                        onChange={(e) => assign(f, e.target.value)}
                        className="min-w-0 flex-1 rounded-md border border-line bg-panel px-1.5 py-1 text-xs text-ink"
                      >
                        <option value="">No template (classic login)</option>
                        {[...templates.values()].map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.def.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {adding === f.id && (
                    <div className="px-2.5 pt-1" style={{ paddingLeft: 12 }}>
                      <NameBox label={`New folder name in ${f.name}`} onSave={(n) => create(n, f.id)} onClose={() => setAdding(null)} />
                    </div>
                  )}
                </div>
              </li>
            );
          })}
          {folders.size === 0 && adding !== "root" && <li className="px-2.5 text-xs text-muted">No folders yet. Folders keep items together and can give them a template.</li>}
        </ul>
      </div>

      {tags.size > 0 && (
        <div>
          <h3 className="mb-1 px-2.5 text-xs font-semibold uppercase tracking-wide text-muted">Tags</h3>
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
    </nav>
  );
}
