"use client";

import { decryptItemWith, keyringFromVault, type Keyring, type OpenedVault, type TemplateDef } from "@pm/crypto";
import { Eye, EyeOff, History, RotateCcw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card, ErrorText } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useDialogs } from "@/components/dialogs";
import { isSecret, type LoginData } from "@/lib/items";
import { When } from "@/components/time-zone";

interface Version {
  id: string;
  revision: number;
  keyVersion: number;
  wrappedDek: string;
  payloadCt: string;
  createdAt: string;
}
interface Decoded {
  v: Version;
  data: LoginData | null;
}

interface Line {
  key: string;
  label: string;
  secret: boolean;
  get: (d: LoginData) => string;
}

/** What can differ between two versions: the common fields plus either the classic login fields or the template's. */
function linesFor(tpl: TemplateDef | null | undefined): Line[] {
  const own: Line[] = tpl
    ? tpl.fields.map((f) => ({ key: f.id, label: f.label, secret: isSecret(f), get: (d) => d.values?.[f.id] ?? "" }))
    : [
        { key: "username", label: "Username", secret: false, get: (d) => d.username },
        { key: "password", label: "Password", secret: true, get: (d) => d.password },
        { key: "url", label: "URL", secret: false, get: (d) => d.url },
      ];
  return [
    { key: "title", label: "Title", secret: false, get: (d) => d.title },
    ...own,
    { key: "notes", label: "Notes", secret: false, get: (d) => d.notes },
    { key: "tags", label: "Tags", secret: false, get: (d) => (d.tags ?? []).join(", ") },
    { key: "expiresAt", label: "Expires on", secret: false, get: (d) => d.expiresAt ?? "" },
    { key: "favorite", label: "Favorite", secret: false, get: (d) => (d.favorite ? "yes" : "") },
  ];
}

/**
 * Earlier versions of one item, like the History tab in KeePass. Everything is decrypted in the browser; the server
 * only keeps the ciphertext each update replaced. Restoring writes an old version as a new revision, so nothing is lost.
 */
export function HistoryPanel({
  vault,
  itemId,
  current,
  template,
  onRestore,
  bare = false,
  ring,
}: {
  vault: OpenedVault;
  itemId: string;
  current: LoginData;
  template?: TemplateDef | null;
  onRestore: (data: LoginData) => Promise<void>;
  /** Without the card frame, for a tab that already has a heading. */
  bare?: boolean;
  /** Keys to open versions with; defaults to the vault keys (shared folders bring their own). */
  ring?: Keyring;
}) {
  const [rows, setRows] = useState<Decoded[] | null>(null);
  const [allowed, setAllowed] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const { confirm: ask } = useDialogs();

  const load = useCallback(async () => {
    try {
      const res = await api<{ versions: Version[] }>("GET", `/items/${itemId}/versions`);
      setRows(
        await Promise.all(
          res.versions.map(async (v) => ({
            v,
            data: await decryptItemWith<LoginData>(ring ?? keyringFromVault(vault.keys), { id: itemId, revision: v.revision, wrappedDek: v.wrappedDek, payloadCt: v.payloadCt }).catch(() => null),
          })),
        ),
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) setAllowed(false); // this member may not see history
      else setError("Could not load the history");
    }
  }, [itemId, vault.keys, ring]);
  useEffect(() => {
    void load();
  }, [load]);

  if (!allowed) return null;

  async function restore(data: LoginData) {
    setBusy(true);
    setError(null);
    try {
      await onRestore(data);
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not restore that version");
    } finally {
      setBusy(false);
    }
  }

  async function removeOne(v: Version) {
    if (!(await ask({ title: `Delete version ${v.revision}?`, message: "Only this earlier version is removed; the item and its other versions stay.", confirmLabel: "Delete version", destructive: true }))) return;
    try {
      await api("DELETE", `/items/${itemId}/versions/${v.id}`);
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not delete that version");
    }
  }

  async function clear() {
    if (!(await ask({ title: "Clear the history?", message: "All earlier versions of this item are deleted. This cannot be undone.", confirmLabel: "Clear history", destructive: true }))) return;
    try {
      await api("DELETE", `/items/${itemId}/versions`);
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not clear the history");
    }
  }

  const lines = linesFor(template);
  const toggle = (id: string) =>
    setShown((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const action =
    rows && rows.length > 0 ? (
      <Button type="button" variant="ghost" size="sm" icon={Trash2} onClick={clear}>
        Clear history
      </Button>
    ) : undefined;
  const body = (
    <>
      <ErrorText error={error} />
      {rows === null ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted">No earlier versions yet. Each time you save a change, the previous version is kept here.</p>
      ) : (
        <ol className="space-y-3">
          {rows.map(({ v, data }) => {
            const changed = data ? lines.filter((l) => l.get(data) !== l.get(current)) : [];
            return (
              <li key={v.id} className="rounded-xl border border-line bg-raised p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="flex items-center gap-2 font-medium">
                    <When at={v.createdAt} />
                    <Badge tone="neutral">version {v.revision}</Badge>
                  </p>
                  <span className="flex gap-1.5">
                    {data && (
                      <Button type="button" variant="soft" size="sm" icon={RotateCcw} disabled={busy || changed.length === 0} onClick={() => restore(data)}>
                        Restore this version
                      </Button>
                    )}
                    <button
                      type="button"
                      aria-label={`Delete version ${v.revision}`}
                      title="Delete this version"
                      onClick={() => void removeOne(v)}
                      className="grid h-7 w-7 place-items-center rounded-md text-muted hover:bg-danger-soft hover:text-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </span>
                </div>
                {!data ? (
                  <p className="mt-2 text-danger">This version could not be decrypted.</p>
                ) : changed.length === 0 ? (
                  <p className="mt-2 text-muted">Same as the current version.</p>
                ) : (
                  <dl className="mt-2 space-y-1.5">
                    {changed.map((l) => (
                      <div key={l.key} className="grid gap-1 sm:grid-cols-[7rem_1fr]">
                        <dt className="text-muted">{l.label}</dt>
                        <dd className="min-w-0 break-words">
                          <span className="rounded bg-danger-soft px-1.5 py-0.5 text-danger line-through decoration-danger/50">
                            {l.secret && !shown.has(v.id) ? "••••••••" : l.get(data) || "(empty)"}
                          </span>
                          {l.secret && (
                            <button type="button" aria-label={shown.has(v.id) ? "Hide old password" : "Show old password"} onClick={() => toggle(v.id)} className="ml-2 inline-grid h-6 w-6 place-items-center rounded text-muted hover:bg-brand-soft hover:text-brand">
                              {shown.has(v.id) ? <EyeOff className="h-3.5 w-3.5" aria-hidden /> : <Eye className="h-3.5 w-3.5" aria-hidden />}
                            </button>
                          )}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </>
  );
  if (bare)
    return (
      <div className="space-y-3">
        {action && <div className="flex justify-end">{action}</div>}
        {body}
      </div>
    );
  return (
    <Card title="History" icon={History} action={action}>
      {body}
    </Card>
  );
}
