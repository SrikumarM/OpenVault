"use client";

import { createVault, decryptItem, encryptItem, entropyBits, generatePassword, type OpenedVault } from "@pm/crypto";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Card, ErrorText, Field, copySecret } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { NotificationBell } from "@/components/notifications";
import { AttachmentsPanel } from "./attachments";
import { SharePanel } from "./share";

interface LoginData {
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
}
interface ItemRow {
  id: string;
  revision: number;
  keyVersion: number;
  data: LoginData;
}
interface ChangeItem {
  id: string;
  revision: number;
  keyVersion: number;
  wrappedDek: string | null;
  payloadCt: string | null;
  deleted: boolean;
}
interface Changes {
  items: ChangeItem[];
  cursor: number;
  hasMore: boolean;
}

const empty: LoginData = { title: "", username: "", password: "", url: "", notes: "" };

export default function VaultPage() {
  const router = useRouter();
  const { status, account, vaults, email, lock, logout, adopt } = useSession();
  const [activeId, setActiveId] = useState<string | null>(null);
  const active: OpenedVault | null = vaults.find((v) => v.id === activeId) ?? null;
  const [items, setItems] = useState<Map<string, ItemRow>>(new Map());
  const [editing, setEditing] = useState<{ id: string | null; data: LoginData; revision: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    if (status === "anonymous") router.replace("/login");
    if (status === "locked") router.replace("/login");
  }, [status, router]);

  // First visit: create the personal vault.
  useEffect(() => {
    if (status !== "unlocked" || !account) return;
    if (vaults.length === 0) {
      const id = crypto.randomUUID();
      createVault(id, account.publicKey, { name: "Personal" })
        .then((v) => api("POST", "/vaults", v.request))
        .then(() => api<{ csrfToken: string }>("GET", "/auth/me"))
        .then((me) => adopt(email ?? "", me.csrfToken, account))
        .catch((e) => setError(e instanceof ApiError ? e.message : "Could not create vault"));
    } else if (!active) {
      setActiveId(vaults[0]!.id);
    }
  }, [status, account, vaults, active, email, adopt]);

  const sync = useCallback(async (vault: OpenedVault) => {
    const next = new Map<string, ItemRow>();
    let cursor = 0;
    for (;;) {
      const page = await api<Changes>("GET", `/vaults/${vault.id}/changes?cursor=${cursor}&limit=200`);
      for (const it of page.items) {
        if (it.deleted || !it.wrappedDek || !it.payloadCt) {
          next.delete(it.id);
          continue;
        }
        const data = await decryptItem<LoginData>(vault.keys, { ...it, wrappedDek: it.wrappedDek, payloadCt: it.payloadCt });
        next.set(it.id, { id: it.id, revision: it.revision, keyVersion: it.keyVersion, data });
      }
      cursor = page.cursor;
      if (!page.hasMore) break;
    }
    setItems(next);
  }, []);

  useEffect(() => {
    if (active) sync(active).catch(() => setError("Could not load items"));
  }, [active, sync]);

  // Drop revealed secrets when the tab is hidden.
  useEffect(() => {
    const hide = () => document.hidden && setRevealed(null);
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, []);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!active || !editing) return;
    const keyVersion = Math.max(...active.keys.keys());
    const vk = active.keys.get(keyVersion)!;
    setError(null);
    try {
      if (editing.id === null) {
        const id = crypto.randomUUID();
        const enc = await encryptItem(vk, keyVersion, id, 1, editing.data);
        await api("POST", `/vaults/${active.id}/items`, { id, type: "login", folderId: null, ...enc });
      } else {
        const rev = editing.revision + 1;
        const enc = await encryptItem(vk, keyVersion, editing.id, rev, editing.data);
        await api("PUT", `/items/${editing.id}`, { baseRevision: editing.revision, ...enc });
      }
      setEditing(null);
      await sync(active);
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "REVISION_CONFLICT"
          ? "This item changed elsewhere. It was reloaded; re-apply your edit."
          : err instanceof ApiError
            ? err.message
            : "Save failed",
      );
      if (err instanceof ApiError && err.code === "REVISION_CONFLICT") {
        setEditing(null);
        await sync(active);
      }
    }
  }

  async function remove(row: ItemRow) {
    if (!active || !confirm(`Delete "${row.data.title}"?`)) return;
    try {
      await api("DELETE", `/items/${row.id}`, { baseRevision: row.revision });
      await sync(active);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Delete failed");
    }
  }

  if (status !== "unlocked") return null;

  const rows = [...items.values()]
    .filter((r) => (r.data.title + r.data.username + r.data.url).toLowerCase().includes(filter.toLowerCase()))
    .sort((a, b) => a.data.title.localeCompare(b.data.title));

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-4">
      <header className="flex items-center justify-between">
        {vaults.length > 1 ? (
          <select
            aria-label="Vault"
            value={activeId ?? ""}
            onChange={(e) => setActiveId(e.target.value)}
            className="rounded-md border border-line bg-panel px-3 py-2 text-lg font-semibold"
          >
            {vaults.map((v) => (
              <option key={v.id} value={v.id}>
                {v.meta.name}
              </option>
            ))}
          </select>
        ) : (
          <h1 className="text-xl font-semibold">{active?.meta.name ?? "Vault"}</h1>
        )}
        <nav className="flex items-center gap-2 text-sm">
          {[
            ["/dashboard", "Overview"],
            ["/transfer", "Import/Export"],
            ["/audit", "Audit"],
            ["/access", "Access"],
            ["/settings", "Settings"],
          ].map(([href, label]) => (
            <Link key={href} href={href!} className="underline">
              {label}
            </Link>
          ))}
          <NotificationBell />
          <Button variant="ghost" onClick={lock}>
            Lock
          </Button>
          <Button variant="ghost" onClick={logout}>
            Sign out
          </Button>
        </nav>
      </header>
      <ErrorText error={error} />

      {active && !editing && <SharePanel vault={active} />}

      {editing ? (
        <>
        <Card title={editing.id ? "Edit login" : "New login"}>
          <form onSubmit={save} className="space-y-3">
            <Field label="Title" required value={editing.data.title} onChange={(e) => setEditing({ ...editing, data: { ...editing.data, title: e.target.value } })} />
            <Field label="Username" autoComplete="off" value={editing.data.username} onChange={(e) => setEditing({ ...editing, data: { ...editing.data, username: e.target.value } })} />
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <Field
                  label="Password"
                  autoComplete="off"
                  value={editing.data.password}
                  hint={editing.data.password ? undefined : `Generator: ${entropyBits()} bits`}
                  onChange={(e) => setEditing({ ...editing, data: { ...editing.data, password: e.target.value } })}
                />
              </div>
              <Button type="button" variant="ghost" onClick={() => setEditing({ ...editing, data: { ...editing.data, password: generatePassword() } })}>
                Generate
              </Button>
            </div>
            <Field label="URL" type="url" value={editing.data.url} onChange={(e) => setEditing({ ...editing, data: { ...editing.data, url: e.target.value } })} />
            <label className="block space-y-1">
              <span className="text-sm font-medium">Notes</span>
              <textarea
                className="w-full rounded-md border border-line bg-panel px-3 py-2 text-sm"
                rows={3}
                value={editing.data.notes}
                onChange={(e) => setEditing({ ...editing, data: { ...editing.data, notes: e.target.value } })}
              />
            </label>
            <div className="flex gap-2">
              <Button type="submit">Save</Button>
              <Button type="button" variant="ghost" onClick={() => setEditing(null)}>
                Cancel
              </Button>
            </div>
          </form>
        </Card>
        {active && editing.id && <AttachmentsPanel vault={active} itemId={editing.id} />}
        </>
      ) : (
        <>
          <div className="flex gap-2">
            <input
              aria-label="Search"
              placeholder="Search"
              className="flex-1 rounded-md border border-line bg-panel px-3 py-2 text-sm"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <Button onClick={() => setEditing({ id: null, data: empty, revision: 0 })}>New login</Button>
          </div>
          <ul className="space-y-2">
            {rows.length === 0 && <li className="text-sm text-muted">No items yet.</li>}
            {rows.map((r) => (
              <li key={r.id} className="rounded-lg border border-line bg-panel p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{r.data.title}</p>
                    <p className="truncate text-sm text-muted">{r.data.username}</p>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button variant="ghost" onClick={() => copySecret(r.data.password)}>
                      Copy
                    </Button>
                    <Button variant="ghost" onClick={() => setRevealed(revealed === r.id ? null : r.id)}>
                      {revealed === r.id ? "Hide" : "Show"}
                    </Button>
                    <Button variant="ghost" onClick={() => setEditing({ id: r.id, data: r.data, revision: r.revision })}>
                      Edit
                    </Button>
                    <Button variant="danger" onClick={() => remove(r)}>
                      Delete
                    </Button>
                  </div>
                </div>
                {revealed === r.id && <code className="mt-2 block break-all text-sm">{r.data.password}</code>}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
