"use client";

import { decryptFolderNameWith, decryptItemWith, keyringFromVault, type Keyring, type OpenedVault } from "@pm/crypto";
import { ArchiveRestore, Folder, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Avatar, Badge, Button, EmptyState, ErrorText, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useDialogs } from "@/components/dialogs";
import { effectiveTemplateId, folderList, type FolderRow, type LoginData, type TemplateRow } from "@/lib/items";

interface BinItem {
  id: string;
  revision: number;
  keyVersion: number;
  wrappedDek: string;
  payloadCt: string;
  folderId: string | null;
  templateId: string | null;
  batchId: string | null;
  deletedAt: string;
  deletedBy: string | null;
}
interface BinFolder {
  id: string;
  parentId: string | null;
  revision: number;
  nameCt: string;
  batchId: string | null;
  deletedAt: string;
  deletedBy: string | null;
}
interface Item extends BinItem {
  data: LoginData | null;
}
interface Fold extends BinFolder {
  name: string;
}

const DAY = 24 * 3600 * 1000;

/** The recycle bin of one vault: restore what was deleted by mistake, or erase it for good. */
export function TrashPanel({
  vault,
  folders: live,
  templates: _templates,
  vaultTemplateId,
  onChanged,
  ring,
}: {
  vault: OpenedVault;
  /** The folders that exist now, to show where an item came from and where it can go. */
  folders: Map<string, FolderRow>;
  templates: Map<string, TemplateRow>;
  vaultTemplateId: string | null;
  onChanged: () => void;
  ring?: Keyring;
}) {
  void _templates;
  const { confirm: ask } = useDialogs();
  const [pick, setPick] = useState<string | null>(null);
  const [dest, setDest] = useState("");
  const [items, setItems] = useState<Item[] | null>(null);
  const [folders, setFolders] = useState<Fold[]>([]);
  const [retention, setRetention] = useState(30);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const keys = ring ?? keyringFromVault(vault.keys);
      const res = await api<{ retentionDays: number; items: BinItem[]; folders: BinFolder[] }>("GET", `/vaults/${vault.id}/trash`);
      setRetention(res.retentionDays);
      setItems(
        await Promise.all(
          res.items.map(async (i) => ({
            ...i,
            data: await decryptItemWith<LoginData>(keys, { id: i.id, revision: i.revision, wrappedDek: i.wrappedDek, payloadCt: i.payloadCt }).catch(() => null),
          })),
        ),
      );
      setFolders(await Promise.all(res.folders.map(async (f) => ({ ...f, name: await decryptFolderNameWith(keys, f, f.nameCt).catch(() => "(unreadable)") }))));
    } catch (e) {
      setError(e instanceof ApiError && e.status === 403 ? "You do not have permission to use the recycle bin in this vault." : "Could not load the recycle bin.");
      setItems([]);
    }
  }, [vault.id, vault.keys, ring]);
  useEffect(() => {
    void load();
  }, [load]);

  async function act(run: () => Promise<unknown>, done: string, itemId?: string) {
    setError(null);
    setNote(null);
    try {
      await run();
      setNote(done);
      setPick(null);
      await load();
      onChanged();
    } catch (e) {
      // The folder it came from is gone and the vault root uses another template: let the person choose a fitting folder.
      if (e instanceof ApiError && e.code === "TEMPLATE_MISMATCH" && itemId) setPick(itemId);
      setError(e instanceof ApiError ? e.message : "That did not work");
    }
  }
  const where = (id: string | null) => (id ? (live.get(id)?.name ?? folders.find((f) => f.id === id)?.name ?? "a deleted folder") : "the vault root");

  const folderOf = useMemo(() => new Map(folders.map((f) => [f.batchId, f.name] as const)), [folders]);
  const q = filter.trim().toLowerCase();
  const shownItems = (items ?? []).filter((i) => !q || `${i.data?.title ?? ""} ${i.data?.username ?? ""}`.toLowerCase().includes(q));
  const shownFolders = folders.filter((f) => !q || f.name.toLowerCase().includes(q));
  const total = (items?.length ?? 0) + folders.length;

  const left = (deletedAt: string) => {
    if (retention === 0) return "kept until the bin is emptied";
    const days = Math.max(0, Math.ceil(retention - (Date.now() - new Date(deletedAt).getTime()) / DAY));
    return `${days} ${days === 1 ? "day" : "days"} left`;
  };
  const meta = (when: string, by: string | null) => `Deleted ${new Date(when).toLocaleString()}${by ? ` by ${by}` : ""} · ${left(when)}`;

  if (items === null) return <p className="text-sm text-muted">Loading…</p>;
  return (
    <div className="space-y-4">
      <ErrorText error={error} />
      {note && (
        <p role="status" className="rounded-lg border border-ok/30 bg-ok-soft px-3 py-2 text-sm">
          {note}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden />
          <input aria-label="Search the recycle bin" placeholder="Search the recycle bin" className={inputClass + " pl-9"} value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <Button
          variant="danger"
          icon={Trash2}
          disabled={total === 0}
          onClick={async () => {
            if (await ask({ title: "Empty the recycle bin?", message: `Everything in it (${total}) is erased for good. This cannot be undone.`, confirmLabel: "Empty bin", destructive: true })) void act(() => api("DELETE", `/vaults/${vault.id}/trash`), "The recycle bin is empty.");
          }}
        >
          Empty bin
        </Button>
      </div>

      {total === 0 ? (
        <EmptyState icon={Trash2} title="The recycle bin is empty">
          {retention === 0 ? "Deleted items stay here until you empty the bin." : `Deleted items stay here for ${retention} days, then they are erased for good.`}
        </EmptyState>
      ) : (
        <ul className="space-y-2.5">
          {shownFolders.map((f) => (
            <li key={f.id} className="rounded-2xl border border-line bg-panel p-3.5 shadow-card">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-warn-soft text-warn">
                    <Folder className="h-5 w-5" aria-hidden />
                  </span>
                  <div className="min-w-0">
                    <p className="truncate font-semibold">{f.name}</p>
                    <p className="truncate text-sm text-muted">Folder · {meta(f.deletedAt, f.deletedBy)}</p>
                  </div>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <Button variant="ghost" size="sm" icon={ArchiveRestore} onClick={() => act(() => api("POST", `/folders/${f.id}/restore`), `Restored the folder "${f.name}".`)}>
                    Restore
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    icon={Trash2}
                    onClick={async () => {
                      if (await ask({ title: `Erase the folder "${f.name}"?`, message: "The folder and everything deleted with it are erased for good.", confirmLabel: "Delete permanently", destructive: true })) void act(() => api("DELETE", `/folders/${f.id}/purge`), `Erased the folder "${f.name}".`);
                    }}
                  >
                    Delete permanently
                  </Button>
                </div>
              </div>
            </li>
          ))}
          {shownItems.map((i) => (
            <li key={i.id} className="rounded-2xl border border-line bg-panel p-3.5 shadow-card">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <Avatar name={i.data?.title ?? "?"} />
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 truncate font-semibold">
                      {i.data?.title ?? "(unreadable)"}
                      {i.batchId && folderOf.get(i.batchId) && <Badge tone="warn">with folder {folderOf.get(i.batchId)}</Badge>}
                    </p>
                    <p className="truncate text-sm text-muted">
                      {i.data?.username ? `${i.data.username} · ` : ""}
                      From {where(i.folderId)} · {meta(i.deletedAt, i.deletedBy)}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <Button variant="ghost" size="sm" icon={ArchiveRestore} onClick={() => act(() => api("POST", `/items/${i.id}/restore`, {}), `Restored "${i.data?.title ?? "item"}".`, i.id)}>
                    Restore
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    icon={Trash2}
                    onClick={async () => {
                      if (await ask({ title: `Erase "${i.data?.title ?? "this item"}"?`, message: "It is erased for good, with its history and files. This cannot be undone.", confirmLabel: "Delete permanently", destructive: true })) void act(() => api("DELETE", `/items/${i.id}/purge`), "Erased for good.");
                    }}
                  >
                    Delete permanently
                  </Button>
                </div>
              </div>
              {pick === i.id && (
                <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-warn-soft px-3 py-2 text-sm">
                  <label className="flex items-center gap-2">
                    Restore into
                    <select aria-label={`Restore ${i.data?.title ?? "item"} into`} value={dest} onChange={(e) => setDest(e.target.value)} className={inputClass + " !w-auto"}>
                      <option value="">Choose a folder…</option>
                      {folderList(live)
                        .filter(({ folder }) => effectiveTemplateId(live, vaultTemplateId, folder.id) === i.templateId)
                        .map(({ folder, depth }) => (
                          <option key={folder.id} value={folder.id}>
                            {"— ".repeat(depth)}
                            {folder.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  <Button size="sm" disabled={!dest} onClick={() => act(() => api("POST", `/items/${i.id}/restore`, { folderId: dest }), `Restored "${i.data?.title ?? "item"}".`, i.id)}>
                    Restore here
                  </Button>
                </div>
              )}
            </li>
          ))}
          {shownItems.length === 0 && shownFolders.length === 0 && <li className="text-sm text-muted">Nothing in the bin matches your search.</li>}
        </ul>
      )}
    </div>
  );
}
