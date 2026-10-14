"use client";

import { clsx } from "clsx";
import { ArchiveRestore } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { Modal } from "@/components/modal";
import { Button, inputClass } from "@/components/ui";

/** What the person chose: bring the folders back too, another folder, or All items (no folder). */
export type RestoreTo = { kind: "chain" } | { kind: "folder"; folderId: string; label: string } | { kind: "top" };

/**
 * "Restore to…": asked only when something cannot simply go back where it was (its folder is in the bin too, or gone).
 * The choices are only places where it can be opened again.
 */
export function RestoreDialog({
  name,
  chain,
  chainBlocked,
  folders = [],
  topAllowed,
  vaultName,
  onChoose,
  onClose,
}: {
  name: string;
  chain: { id: string; name: string }[] | null;
  chainBlocked?: string | null;
  folders?: { id: string; label: string }[];
  topAllowed: boolean;
  vaultName: string;
  onChoose: (to: RestoreTo) => Promise<void>;
  onClose: () => void;
}) {
  const first: RestoreTo["kind"] = chain ? "chain" : folders.length ? "folder" : "top";
  const [kind, setKind] = useState<RestoreTo["kind"]>(first);
  const [folderId, setFolderId] = useState(folders[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const path = chain?.map((c) => c.name).join(" / ");

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    try {
      if (kind === "folder") await onChoose({ kind, folderId, label: folders.find((f) => f.id === folderId)?.label ?? "" });
      else await onChoose(kind === "chain" ? { kind } : { kind: "top" });
    } finally {
      setBusy(false);
    }
  }

  const option = (k: RestoreTo["kind"], title: ReactNode, text: ReactNode, extra?: ReactNode) => (
    <div className={clsx("rounded-xl p-3 ring-1 transition", kind === k ? "bg-brand-soft ring-brand/40" : "ring-line hover:bg-raised")}>
      <label className="flex cursor-pointer gap-3">
        <input type="radio" name="to" className="mt-1 accent-brand" checked={kind === k} onChange={() => setKind(k)} />
        <span className="min-w-0">
          <span className="block text-sm font-semibold">{title}</span>
          <span className="block text-xs text-muted">{text}</span>
        </span>
      </label>
      {extra}
    </div>
  );

  return (
    <Modal title="Restore to…" description={`"${name}" cannot go straight back where it was. Choose where it goes.`} size="sm" onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        <fieldset className="space-y-2">
          <legend className="sr-only">Where to restore it</legend>
          {chain &&
            option(
              "chain",
              <>Put it back in {path} and restore {chain.length === 1 ? "that folder" : "those folders"} too</>,
              chain.length === 1
                ? "The folder comes back from the recycle bin. Whatever else was deleted with it stays there until you restore it."
                : `${chain.length} folders come back from the recycle bin. Whatever else was deleted with them stays there until you restore it.`,
            )}
          {!chain && chainBlocked && <p className="rounded-xl bg-raised/60 p-3 text-xs text-muted">{chainBlocked}</p>}
          {folders.length > 0 &&
            option(
              "folder",
              "Choose a folder",
              "Only folders where it can be opened are listed.",
              kind === "folder" && (
                <select aria-label="Folder to restore into" value={folderId} onChange={(e) => setFolderId(e.target.value)} className={inputClass + " ml-7 mt-2 !w-[calc(100%-1.75rem)]"}>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
                </select>
              ),
            )}
          {topAllowed && option("top", <>Restore to All items</>, `Not in a folder: it shows under All items in ${vaultName}. You can move it into a folder later.`)}
        </fieldset>
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" icon={ArchiveRestore} loading={busy} disabled={kind === "folder" && !folderId}>
            Restore
          </Button>
        </div>
      </form>
    </Modal>
  );
}
