"use client";

import { DatabaseBackup } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, ErrorText, Field, Notice, TextArea } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { withBase } from "@/lib/base-path";

const PIECE = 5 * 1024 * 1024;
const AGE_MAGIC = "age-encryption.org/v1";

/** Sends the file in pieces (the server takes up to 5 MiB at a time), so any size goes through the web port. */
async function upload(file: File, token: string, onProgress: (sent: number) => void): Promise<string> {
  const headers = { "x-setup-token": token };
  const { uploadId } = await api<{ uploadId: string }>("POST", "/setup/restore/uploads", undefined, headers);
  for (let offset = 0; offset < file.size; offset += PIECE) {
    const res = await fetch(withBase(`/api/v1/setup/restore/uploads/${uploadId}?offset=${offset}`), {
      method: "PUT",
      headers: { ...headers, "content-type": "application/octet-stream" },
      body: file.slice(offset, offset + PIECE),
      credentials: "same-origin",
    });
    if (!res.ok) {
      const json = (await res.json().catch(() => undefined)) as { error?: { code?: string; message?: string } } | undefined;
      throw new ApiError(res.status, json?.error?.code ?? "ERROR", json?.error?.message ?? res.statusText);
    }
    onProgress(Math.min(file.size, offset + PIECE));
  }
  return uploadId;
}

/**
 * First-run restore (ADR-019 §7 A): a new server with an empty database takes a backup file instead of a new
 * organization. Nothing exists here yet, so nothing is overwritten. Afterwards everyone signs in as before.
 */
export function RestoreFromBackup() {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [encrypted, setEncrypted] = useState(false);
  const [uploaded, setUploaded] = useState<{ file: File; id: string } | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ users: number; vaults: number } | null>(null);

  async function choose(f: File | null) {
    setFile(f);
    setError(null);
    setEncrypted(!!f && (await f.slice(0, AGE_MAGIC.length).text()) === AGE_MAGIC);
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!file) return setError("Choose the backup file.");
    const form = new FormData(e.currentTarget);
    const token = String(form.get("token") ?? "").trim();
    const keyFile = form.get("keyFile");
    let identity = String(form.get("identity") ?? "").trim();
    if (!identity && keyFile instanceof File && keyFile.size > 0) identity = await keyFile.text();
    if (encrypted && !identity) return setError("This backup is encrypted. Paste its private key or choose the key file.");
    setBusy(true);
    setError(null);
    try {
      // a refused restore (a wrong key) keeps the upload, so trying again does not send the file twice
      const id = uploaded?.file === file ? uploaded.id : await upload(file, token, setProgress);
      setUploaded({ file, id });
      setProgress(null);
      setDone(await api("POST", "/setup/restore", { uploadId: id, identity: identity || undefined }, { "x-setup-token": token }));
    } catch (err) {
      if (err instanceof ApiError && err.code === "NOT_FOUND") setUploaded(null);
      setError(err instanceof ApiError ? err.message : "The restore failed");
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  if (done) {
    return (
      <div className="space-y-4">
        <h1 className="text-xl font-extrabold">Restored</h1>
        <Notice tone="ok">
          Restored {done.users === 1 ? "1 person" : `${done.users} people`} and {done.vaults === 1 ? "1 vault" : `${done.vaults} vaults`}. Sign in with your usual password; passkeys and vaults work as before.
        </Notice>
        <Button className="w-full" onClick={() => router.replace("/login")}>
          Go to sign in
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <div>
        <h1 className="text-xl font-extrabold">Restore from a backup</h1>
        <p className="mt-1 text-sm text-muted">Bring an organization back on this new server from a backup file made by this app (downloaded from Backups, or from your storage).</p>
      </div>
      <Notice tone="info">This server must use the same AUDIT_HMAC_KEY as the one the backup came from. Otherwise the restore is refused, because two-step sign-in and backup destinations could not be opened.</Notice>
      <label className="block space-y-1.5">
        <span className="text-[13px] font-semibold text-ink">Backup file</span>
        <input type="file" required accept=".dump,.age" onChange={(e) => void choose(e.target.files?.[0] ?? null)} className="block w-full text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-brand-soft file:px-3 file:py-2 file:font-semibold file:text-brand" />
        {file && (
          <span className="block text-xs text-muted">
            {(file.size / 1024 ** 2).toFixed(1)} MB{encrypted ? ", encrypted" : ""}
          </span>
        )}
      </label>
      {encrypted && (
        <div className="space-y-3 rounded-xl border border-line p-4">
          <TextArea name="identity" label="Private key" rows={2} placeholder="AGE-SECRET-KEY-1…" className="font-mono text-xs" autoComplete="off" spellCheck={false} />
          <label className="block space-y-1.5">
            <span className="text-[13px] font-semibold text-ink">Or the key file</span>
            <input type="file" name="keyFile" accept=".txt,.key" className="block w-full text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-raised file:px-3 file:py-2 file:font-semibold" />
          </label>
          <p className="text-xs text-muted">Used for this restore only. It is never stored or logged.</p>
        </div>
      )}
      <Field name="token" label="Setup token" required autoComplete="off" hint="Printed in the API server's console when it starts, or SETUP_TOKEN from its .env." />
      <ErrorText error={error} />
      {progress !== null && file && (
        <div aria-live="polite" className="space-y-1">
          <div className="h-1.5 overflow-hidden rounded-full bg-raised">
            <div className="h-full bg-brand transition-all" style={{ width: `${Math.round((progress / file.size) * 100)}%` }} />
          </div>
          <p className="text-xs text-muted">Uploading… {Math.round((progress / file.size) * 100)}%</p>
        </div>
      )}
      <Button type="submit" icon={DatabaseBackup} className="w-full" disabled={busy} loading={busy}>
        {busy ? (progress !== null ? "Uploading…" : "Restoring…") : "Restore"}
      </Button>
    </form>
  );
}
