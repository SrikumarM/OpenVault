"use client";

import { HardDriveDownload, Lock } from "lucide-react";
import { useEffect, useState } from "react";
import { SectionPanel } from "@/components/section-list";
import { Badge, Button, ErrorText, Notice } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { CANCELLED, useStepUp } from "@/lib/step-up";
import { withBase } from "@/lib/base-path";
import type { Key } from "./types";

/** What the API answers for an offline backup (apps/api/src/backups/backup.service.ts). */
interface Offline {
  id: string;
  status: "RUNNING" | "READY" | "FAILED";
  fileName: string;
  encrypted: boolean;
  keyFingerprints: string[];
  size?: number;
  sha256?: string;
  error?: string;
}

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");
const size = (n = 0) => (n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);

/**
 * A backup made now and saved to this computer by the browser: not a job, never uploaded. Encrypted to the chosen
 * keys, so the file on a laptop is useless without a private key.
 */
export function OfflineBackup({ keys }: { keys: Key[] }) {
  const { run, ensure } = useStepUp();
  const active = keys.filter((k) => !k.retiredAt);
  const [encrypt, setEncrypt] = useState(active.length > 0);
  const [keyIds, setKeyIds] = useState(active.map((k) => k.id));
  const [backup, setBackup] = useState<Offline | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function download(o: Offline) {
    if (!(await ensure({ title: "Download the backup", message: "This file holds the whole database. Enter your account password to download it." }))) return;
    Object.assign(document.createElement("a"), { href: withBase(`/api/v1/backups/offline/${o.id}/download`), download: o.fileName }).click();
  }

  // Look every few seconds while it is being made, and download it as soon as it is ready.
  useEffect(() => {
    if (backup?.status !== "RUNNING") return;
    const t = setTimeout(async () => {
      try {
        const next = await api<Offline>("GET", `/backups/offline/${backup.id}`);
        setBackup(next);
        if (next.status === "READY") void download(next);
      } catch (e) {
        setError(msg(e));
        setBackup(null);
      }
    }, 2000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- download only reads the step-up hook
  }, [backup]);

  async function start() {
    setError(null);
    if (encrypt && keyIds.length === 0) return setError("Choose at least one key, or untick encryption.");
    setBusy(true);
    try {
      const r = await run(() => api<{ id: string }>("POST", "/backups/offline", { encrypt, keyIds: encrypt ? keyIds : [] }));
      if (r !== CANCELLED) setBackup({ id: r.id, status: "RUNNING", fileName: "", encrypted: encrypt, keyFingerprints: [] });
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  }

  const running = backup?.status === "RUNNING";
  return (
    <SectionPanel title="Offline backup">
      <div className="space-y-5 px-5 py-5 sm:px-6">
        <p className="max-w-prose text-sm text-muted">
          Makes a full backup of the database now and saves it to this computer. It is not a job and is not sent to any destination. Keep the file somewhere safe and offline; it restores like any other backup.
        </p>
        <ErrorText error={error} />

        <fieldset className="space-y-3 rounded-xl border border-line p-4" disabled={running}>
          <label className="flex cursor-pointer items-start gap-2.5 text-sm">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-brand" checked={encrypt} onChange={(e) => setEncrypt(e.target.checked)} />
            <span>
              <span className="font-semibold">Encrypt the file</span>
              <span className="block text-xs text-muted">Only the private keys of the public keys you choose can open it. The server keeps none.</span>
            </span>
          </label>
          {encrypt &&
            (active.length === 0 ? (
              <Notice tone="warn">There are no active keys yet. Add one under Encryption keys first, or untick encryption.</Notice>
            ) : (
              <div className="space-y-2 pl-6">
                {active.map((k) => (
                  <label key={k.id} className="flex cursor-pointer items-center gap-2 text-sm">
                    <input type="checkbox" className="h-4 w-4 accent-brand" checked={keyIds.includes(k.id)} onChange={(e) => setKeyIds(e.target.checked ? [...keyIds, k.id] : keyIds.filter((x) => x !== k.id))} />
                    <span className="font-medium">{k.name}</span>
                    <span className="font-mono text-[11px] text-muted">{k.fingerprint}</span>
                  </label>
                ))}
              </div>
            ))}
          {!encrypt && <Notice tone="warn">Unencrypted, anyone with the file can read account details and the audit log. Vault contents stay end-to-end encrypted either way.</Notice>}
        </fieldset>

        <Button icon={HardDriveDownload} loading={busy || running} onClick={() => void start()} disabled={running}>
          {running ? "Making the backup…" : "Back up and download"}
        </Button>

        {backup?.status === "FAILED" && <ErrorText error={`The backup failed: ${backup.error}`} />}
        {backup?.status === "READY" && (
          <div className="space-y-2 rounded-xl border border-line p-4 text-sm">
            <p className="flex flex-wrap items-center gap-2">
              <span className="break-all font-mono">{backup.fileName}</span>
              <span className="text-muted">{size(backup.size)}</span>
              {backup.encrypted && (
                <Badge tone="ok">
                  <Lock className="mr-1 inline h-3 w-3" aria-hidden />
                  Encrypted
                </Badge>
              )}
            </p>
            <p className="text-xs text-muted">
              SHA-256 <span className="break-all font-mono text-ink">{backup.sha256}</span>
            </p>
            <p className="text-xs text-muted">Kept on the server for an hour, then deleted.</p>
            <Button size="sm" variant="soft" icon={HardDriveDownload} onClick={() => void download(backup)}>
              Download again
            </Button>
          </div>
        )}
      </div>
    </SectionPanel>
  );
}
