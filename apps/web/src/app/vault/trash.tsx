"use client";

import { EntityIcon } from "@/components/entity-icon";
import { decryptFolderNameWith, decryptItemWith, type OpenedVault } from "@pm/crypto";
import { ArchiveRestore, Folder, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Button, EmptyState, ErrorText, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useDialogs } from "@/components/dialogs";
import { folderPath, type LoginData, type VaultData } from "@/lib/items";
import { folderRestorePlan, restorePlan } from "@/lib/restore";
import { RestoreDialog, type RestoreTo } from "./restore-dialog";
import { When } from "@/components/time-zone";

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

type Restoring =
  | { kind: "item"; item: Item; plan: Extract<ReturnType<typeof restorePlan>, { kind: "choose" }> }
  | { kind: "folder"; folder: Fold; chain: { id: string; name: string }[] };

/**
 * The recycle bin of one vault: restore what was deleted by mistake, or erase it for good. Something whose folder is
 * gone (or in the bin too) asks where it should go, offering only places where it can be opened again.
 */
export function TrashPanel({
  vault,
  data,
  onChanged,
}: {
  vault: OpenedVault;
  /** The vault as it is now: its folders (where things came from and can go) and shared parts (which key fits where). */
  data: VaultData;
  onChanged: () => void;
}) {
  const live = data.folders;
  const { confirm: ask } = useDialogs();
  const [restoring, setRestoring] = useState<Restoring | null>(null);
  const [items, setItems] = useState<Item[] | null>(null);
  const [folders, setFolders] = useState<Fold[]>([]);
  const [retention, setRetention] = useState(30);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const keys = data.ring;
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
  }, [vault.id, data.ring]);
  useEffect(() => {
    void load();
  }, [load]);

  async function act(run: () => Promise<unknown>, done: string) {
    setError(null);
    setNote(null);
    try {
      await run();
      setNote(done);
      await load();
      onChanged();
      return true;
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "That did not work");
      return false;
    }
  }
  const binRefs = () => folders.map((f) => ({ id: f.id, parentId: f.parentId, name: f.name }));
  const title = (i: Item) => i.data?.title ?? "item";

  /** Straight back when its folder is there; otherwise ask where (only places where it can be opened). */
  function restoreItem(i: Item) {
    const plan = restorePlan(i, binRefs(), data);
    if (plan.kind === "stuck") return setError(plan.reason);
    if (plan.kind === "choose") return setRestoring({ kind: "item", item: i, plan });
    void (async () => {
      const ok = await act(() => api("POST", `/items/${i.id}/restore`, { folderId: plan.folderId }), `Restored "${title(i)}" to ${plan.label}.`);
      // Its folder went away meanwhile: ask instead.
      if (!ok) onChanged();
    })();
  }
  async function restoreItemTo(i: Item, to: RestoreTo, chain: { name: string }[] | null) {
    const body = to.kind === "chain" ? { withFolders: true } : { folderId: to.kind === "folder" ? to.folderId : null };
    const label = to.kind === "chain" ? (chain ?? []).map((c) => c.name).join(" / ") : to.kind === "folder" ? to.label : `All items in ${vault.meta.name}`;
    if (await act(() => api("POST", `/items/${i.id}/restore`, body), `Restored "${title(i)}" to ${label}.`)) setRestoring(null);
  }
  function restoreFolder(f: Fold) {
    const plan = folderRestorePlan(f, binRefs(), data);
    if (plan.kind === "choose") return setRestoring({ kind: "folder", folder: f, chain: plan.chain });
    void act(() => api("POST", `/folders/${f.id}/restore`), `Restored the folder "${f.name}".`);
  }
  async function restoreFolderTo(f: Fold, to: RestoreTo) {
    const where = to.kind === "chain" ? " with the folders above it" : " to All items";
    if (await act(() => api("POST", `/folders/${f.id}/restore`, to.kind === "chain" ? { withFolders: true } : {}), `Restored the folder "${f.name}"${where}.`)) setRestoring(null);
  }

  const where = (id: string | null) => {
    if (!id) return "All items";
    if (live.has(id)) return folderPath(live, id);
    const binned = folders.find((f) => f.id === id);
    return binned ? `${binned.name} (in the bin)` : "a folder erased for good";
  };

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
  const meta = (when: string, by: string | null) => (
    <>
      Deleted <When at={when} />
      {by ? ` by ${by}` : ""} · {left(when)}
    </>
  );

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
            <li key={f.id} className="surface p-3.5 shadow-card">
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
                  <Button variant="ghost" size="sm" icon={ArchiveRestore} onClick={() => restoreFolder(f)}>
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
            <li key={i.id} className="surface p-3.5 shadow-card">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <EntityIcon icon={i.data?.icon} name={i.data?.title ?? "?"} />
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
                  <Button variant="ghost" size="sm" icon={ArchiveRestore} onClick={() => restoreItem(i)}>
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
            </li>
          ))}
          {shownItems.length === 0 && shownFolders.length === 0 && <li className="text-sm text-muted">Nothing in the bin matches your search.</li>}
        </ul>
      )}
      {restoring?.kind === "item" && (
        <RestoreDialog
          name={title(restoring.item)}
          chain={restoring.plan.chain}
          chainBlocked={restoring.plan.chainBlocked}
          folders={restoring.plan.folders}
          topAllowed={restoring.plan.topAllowed}
          vaultName={vault.meta.name}
          onChoose={(to) => restoreItemTo(restoring.item, to, restoring.plan.chain)}
          onClose={() => setRestoring(null)}
        />
      )}
      {restoring?.kind === "folder" && (
        <RestoreDialog
          name={restoring.folder.name}
          chain={restoring.chain}
          topAllowed
          vaultName={vault.meta.name}
          onChoose={(to) => restoreFolderTo(restoring.folder, to)}
          onClose={() => setRestoring(null)}
        />
      )}
    </div>
  );
}
