"use client";

import { decryptAttachmentContentWith, decryptAttachmentMetaWith, encryptAttachmentWith, keyringFromVault, vaultKid, type AttachmentMeta, type Keyring, type OpenedVault } from "@pm/crypto";
import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from "react";
import { Download, FileLock2, Paperclip, Trash2 } from "lucide-react";
import { Button, Card, ErrorText } from "@/components/ui";
import { api, apiBytes, ApiError } from "@/lib/api";
import { useDialogs } from "@/components/dialogs";

const MAX_BYTES = 5 * 1024 * 1024;

interface Row {
  id: string;
  keyVersion: number;
  wrappedKey: string;
  metaCt: string;
  uploaded: boolean;
  meta: AttachmentMeta | null;
}

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong");

/** Files are encrypted in the browser with their own key; the server never sees names, types or contents. */
/** `ring` opens existing files; `write` is the key new files are wrapped with (the item's: a share key inside shared parts). */
export function AttachmentsPanel({ vault, itemId, ring, write }: { vault: OpenedVault; itemId: string; ring?: Keyring; write?: { key: Uint8Array; kid: string } }) {
  const keys = useMemo(() => ring ?? keyringFromVault(vault.keys), [ring, vault.keys]);
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { confirm: ask } = useDialogs();

  const load = useCallback(async () => {
    const list = (await api<{ attachments: Omit<Row, "meta">[] }>("GET", `/items/${itemId}/attachments`)).attachments;
    setRows(
      await Promise.all(
        list.map(async (a) => ({ ...a, meta: await decryptAttachmentMetaWith(keys, a).catch(() => null) })),
      ),
    );
  }, [itemId, keys]);

  useEffect(() => {
    load().catch(() => setError("Could not load attachments"));
  }, [load]);

  async function add(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    if (file.size > MAX_BYTES) return setError("Files can be at most 5 MB");
    setBusy(true);
    try {
      const latest = Math.max(...vault.keys.keys());
      const w = write ?? { key: vault.keys.get(latest)!, kid: vaultKid(latest) };
      const id = crypto.randomUUID();
      const data = new Uint8Array(await file.arrayBuffer());
      const enc = await encryptAttachmentWith(w.key, w.kid, id, data, { name: file.name, type: file.type || "application/octet-stream", size: file.size });
      await api("POST", `/items/${itemId}/attachments`, { id, metaCt: enc.metaCt, wrappedKey: enc.wrappedKey, keyVersion: enc.keyVersion, size: enc.content.length });
      try {
        await apiBytes("PUT", `/attachments/${id}/content`, enc.content);
      } catch (err) {
        await api("DELETE", `/attachments/${id}`).catch(() => undefined); // do not leave an empty shell behind
        throw err;
      }
      await load();
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }

  async function download(r: Row) {
    setError(null);
    try {
      const bytes = await apiBytes("GET", `/attachments/${r.id}/content`);
      const plain = await decryptAttachmentContentWith(keys, r, bytes!);
      const url = URL.createObjectURL(new Blob([plain as BlobPart], { type: "application/octet-stream" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = r.meta?.name ?? "attachment";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(msg(err));
    }
  }

  async function remove(r: Row) {
    if (!(await ask({ title: `Delete "${r.meta?.name ?? "attachment"}"?`, message: "The encrypted file is removed from the server.", confirmLabel: "Delete", destructive: true }))) return;
    try {
      await api("DELETE", `/attachments/${r.id}`);
      await load();
    } catch (err) {
      setError(msg(err));
    }
  }

  return (
    <Card title="Attachments" icon={Paperclip}>
      <ErrorText error={error} />
      <ul className="divide-y divide-line text-sm">
        {rows.length === 0 && <li className="text-muted">No files attached.</li>}
        {rows.map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-3 py-2">
            <span className="flex min-w-0 items-center gap-2 truncate">
              <FileLock2 className="h-4 w-4 shrink-0 text-brand" aria-hidden />{r.meta?.name ?? "Unreadable file"} <span className="text-muted">{r.meta ? `${Math.ceil(r.meta.size / 1024)} KB` : ""}</span>
            </span>
            <span className="flex shrink-0 gap-1">
              <Button type="button" variant="ghost" size="sm" icon={Download} disabled={!r.uploaded} onClick={() => download(r)}>
                Download
              </Button>
              <Button type="button" variant="danger" size="sm" icon={Trash2} onClick={() => remove(r)}>
                Delete
              </Button>
            </span>
          </li>
        ))}
      </ul>
      <label className="mt-3 block space-y-1 text-sm">
        <span className="font-medium">Attach a file (up to 5 MB, encrypted before upload)</span>
        <input type="file" aria-label="Attach a file" disabled={busy} onChange={add} className="block w-full cursor-pointer rounded-lg border border-dashed border-line bg-raised p-3 text-sm text-muted file:mr-3 file:cursor-pointer file:rounded-lg file:border-0 file:bg-brand-soft file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-brand hover:border-brand/50" />
      </label>
    </Card>
  );
}
