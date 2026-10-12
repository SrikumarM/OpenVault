"use client";

import type { OpenedVault } from "@pm/crypto";
import { clsx } from "clsx";
import { ArrowRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Modal } from "@/components/modal";
import { Button, inputClass } from "@/components/ui";
import { folderList, folderPath, loadVaultData, type VaultData } from "@/lib/items";
import { useSession } from "@/lib/session";
import { ShareDialog, type ShareTarget } from "../../vault/share-dialog";

type What = "vault" | "folder" | "item";

/**
 * Start a share from here: a whole vault, one folder, or one item, of a vault you own. The sharing itself is the same
 * as from inside the vault (a key sealed to each person after their fingerprint was checked).
 */
export function NewShareDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => Promise<void> }) {
  const router = useRouter();
  const { vaults, setActiveVault } = useSession();
  const owned = useMemo(() => vaults.filter((v) => v.owner !== false), [vaults]);
  const [vaultId, setVaultId] = useState(owned[0]?.id ?? "");
  const [what, setWhat] = useState<What>("folder");
  const [pick, setPick] = useState("");
  const [q, setQ] = useState("");
  const [data, setData] = useState<VaultData | null>(null);
  const [sharing, setSharing] = useState<{ vault: OpenedVault; data: VaultData; target: ShareTarget } | null>(null);
  const vault = owned.find((v) => v.id === vaultId);

  useEffect(() => {
    setData(null);
    setPick("");
    if (vault) loadVaultData(vault).then(setData, () => setData(null));
  }, [vault]);

  const items = data ? [...data.items.values()].filter((r) => !q.trim() || r.data.title.toLowerCase().includes(q.trim().toLowerCase())).sort((a, b) => a.data.title.localeCompare(b.data.title)) : [];

  function next(e: FormEvent) {
    e.preventDefault();
    if (!vault) return;
    if (what === "vault") {
      // The vault's own sharing page: who has it, with a key sealed to each.
      setActiveVault(vault.id);
      router.push("/vault?view=share");
      return;
    }
    if (!data || !pick) return;
    const name = what === "folder" ? folderPath(data.folders, pick) : (data.items.get(pick)?.data.title ?? "item");
    setSharing({ vault, data, target: { scopeType: what === "folder" ? "FOLDER" : "ITEM", scopeId: pick, name } });
  }

  if (sharing)
    return (
      <ShareDialog
        vault={sharing.vault}
        data={sharing.data}
        target={sharing.target}
        onClose={onClose}
        onChanged={async () => {
          const fresh = await loadVaultData(sharing.vault);
          setSharing({ ...sharing, data: fresh });
          await onChanged();
        }}
      />
    );

  const choice = (k: What, title: string, text: string) => (
    <label className={clsx("flex cursor-pointer gap-3 rounded-xl p-3 ring-1 transition", what === k ? "bg-brand-soft ring-brand/40" : "ring-line hover:bg-raised")}>
      <input type="radio" name="what" className="mt-1 accent-brand" checked={what === k} onChange={() => (setWhat(k), setPick(""))} />
      <span>
        <span className="block text-sm font-semibold">{title}</span>
        <span className="block text-xs text-muted">{text}</span>
      </span>
    </label>
  );

  return (
    <Modal title="New share" description="Share a whole vault, one folder or one item with colleagues." onClose={onClose}>
      <form onSubmit={next} className="space-y-4">
        {owned.length === 0 ? (
          <p className="text-sm text-muted">You do not own a vault yet. Create one on the Vaults page first.</p>
        ) : (
          <>
            <label className="block space-y-1.5">
              <span className="text-[13px] font-semibold">From the vault</span>
              <select value={vaultId} onChange={(e) => setVaultId(e.target.value)} className={inputClass}>
                {owned.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.meta.name}
                  </option>
                ))}
              </select>
            </label>
            <fieldset className="space-y-2">
              <legend className="mb-1 text-[13px] font-semibold">What</legend>
              {choice("vault", "The whole vault", "Everything in it, now and later.")}
              {choice("folder", "A folder", "That folder and everything in it, nothing else.")}
              {choice("item", "An item", "Just that one item.")}
            </fieldset>
            {what === "folder" && (
              <label className="block space-y-1.5">
                <span className="text-[13px] font-semibold">Folder</span>
                <select value={pick} onChange={(e) => setPick(e.target.value)} className={inputClass} disabled={!data}>
                  <option value="">{data ? (data.folders.size ? "Choose a folder…" : "This vault has no folders") : "Loading…"}</option>
                  {data &&
                    folderList(data.folders).map(({ folder, depth }) => (
                      <option key={folder.id} value={folder.id}>
                        {"— ".repeat(depth)}
                        {folder.name}
                      </option>
                    ))}
                </select>
              </label>
            )}
            {what === "item" && (
              <div className="space-y-1.5">
                <label className="block space-y-1.5">
                  <span className="text-[13px] font-semibold">Item</span>
                  <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by title" className={inputClass} />
                </label>
                <ul aria-label="Items" className="max-h-52 overflow-auto rounded-xl ring-1 ring-line">
                  {!data ? (
                    <li className="px-3 py-2 text-sm text-muted">Loading…</li>
                  ) : items.length === 0 ? (
                    <li className="px-3 py-2 text-sm text-muted">No item matches.</li>
                  ) : (
                    items.slice(0, 100).map((r) => (
                      <li key={r.id}>
                        <label className={clsx("flex cursor-pointer items-center gap-2 px-3 py-2 text-sm", pick === r.id ? "bg-brand-soft" : "hover:bg-raised")}>
                          <input type="radio" name="item" className="accent-brand" checked={pick === r.id} onChange={() => setPick(r.id)} />
                          <span className="truncate">{r.data.title}</span>
                        </label>
                      </li>
                    ))
                  )}
                </ul>
              </div>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" icon={ArrowRight} disabled={!vault || (what !== "vault" && !pick)}>
            Continue
          </Button>
        </div>
      </form>
    </Modal>
  );
}
