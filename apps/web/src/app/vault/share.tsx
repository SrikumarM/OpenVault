"use client";

import { fromB64u, rotateVaultKey, sealVaultKeyFor, type OpenedVault } from "@pm/crypto";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Share2 } from "lucide-react";
import { Avatar, Badge, Button, Card, ErrorText, Field, Notice, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useDialogs } from "@/components/dialogs";
import { KeyStatus, useKeyCheck } from "@/components/key-check";
import { pinKeys } from "@/lib/key-pins";
import { checkFound, checkKeys } from "@/lib/scope-share";
import { useSession } from "@/lib/session";

interface Member {
  userId: string;
  email: string;
  publicKey: string | null;
  publicKeyFingerprint: string | null;
  owner: boolean;
  grants: { permission: string; expiresAt: string | null }[];
}
interface Found {
  userId: string;
  email: string;
  publicKey: string;
  publicKeyFingerprint: string;
  /** Worked out in this browser from publicKey; the server's label is never shown or trusted. */
  fp: string;
  changed: boolean;
  known: boolean;
}

const LEVELS: Record<string, { label: string; permissions: string[] }> = {
  read: { label: "Read only", permissions: ["vault.read", "folder.read", "item.read"] },
  edit: {
    label: "Read and edit",
    permissions: ["vault.read", "folder.read", "item.read", "item.history_read", "item.create", "item.update", "folder.create"],
  },
};

const msg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : "Something went wrong");

/** Who can open the vault, and adding or removing people. `bare` leaves out the card frame (inside a dialog). */
export function SharePanel({ vault, bare = false }: { vault: OpenedVault; bare?: boolean }) {
  const { account, reloadVaults } = useSession();
  const [members, setMembers] = useState<Member[] | null>(null);
  const [found, setFound] = useState<Found | null>(null);
  const [level, setLevel] = useState("read");
  const [expires, setExpires] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { confirm: ask } = useDialogs();
  const keyCheck = useKeyCheck();

  const refresh = useCallback(async () => {
    try {
      setMembers((await api<{ members: Member[] }>("GET", `/vaults/${vault.id}/members`)).members);
    } catch {
      setMembers(null); // not allowed to see sharing for this vault
    }
  }, [vault.id]);
  useEffect(() => {
    refresh();
  }, [refresh]);

  async function lookup(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const email = String(new FormData(e.currentTarget).get("email"));
      if (!account) return;
      setFound(await checkFound(account.accountKey, await api<Omit<Found, "fp" | "changed" | "known">>("GET", `/users/lookup?email=${encodeURIComponent(email)}`)));
    } catch (err) {
      setFound(null);
      setError(err instanceof ApiError && err.status === 404 ? "No colleague with that address." : msg(err));
    }
  }

  async function confirmShare() {
    if (!found || !account) return;
    setError(null);
    try {
      // "It matches" is the check: remember it, so a later key replacement need not ask about them again.
      await pinKeys(account.accountKey, { [found.userId]: found.fp });
      const keyVersion = Math.max(...vault.keys.keys());
      const envelope = await sealVaultKeyFor(vault.id, keyVersion, vault.keys.get(keyVersion)!, fromB64u(found.publicKey));
      await api("POST", `/vaults/${vault.id}/members`, {
        userId: found.userId,
        keyVersion,
        envelope,
        publicKeyFingerprint: found.fp,
        permissions: LEVELS[level]!.permissions,
        ...(expires ? { expiresAt: new Date(`${expires}T23:59:59`).toISOString() } : {}),
      });
      setNotice(`Shared with ${found.email}.`);
      setFound(null);
      await refresh();
    } catch (err) {
      setError(msg(err));
    }
  }

  /**
   * Remove the member, then replace the vault key so their copy of it stops being useful for new data. Every remaining
   * key is settled first (yours from your private key, the others checked against your pins), so a refusal or a
   * missing key removes nobody.
   */
  async function remove(m: Member) {
    if (!account || !keyCheck || !(await ask({ title: `Remove ${m.email}?`, message: "They keep anything they already saw, but lose access to new data. The vault key is replaced right after.", confirmLabel: "Remove", destructive: true }))) return;
    setError(null);
    let removed = false;
    try {
      const remaining = (await api<{ members: Member[] }>("GET", `/vaults/${vault.id}/members`)).members.filter((r) => r.userId !== m.userId);
      const keys = await checkKeys(remaining, async (r) => r, await keyCheck());
      await api("DELETE", `/vaults/${vault.id}/members/${m.userId}`);
      removed = true;
      const items: { id: string; revision: number; keyVersion: number; wrappedDek: string }[] = [];
      const folders: { id: string; revision: number; nameCt: string }[] = [];
      const templates: { id: string; revision: number; definitionCt: string }[] = [];
      let cursor = 0;
      for (;;) {
        const page = await api<{
          items: { id: string; revision: number; keyVersion: number; wrappedDek: string | null; deleted: boolean }[];
          folders: { id: string; revision: number; nameCt: string | null; deleted: boolean }[];
          templates: { id: string; revision: number; definitionCt: string | null; deleted: boolean }[];
          cursor: number;
          hasMore: boolean;
        }>("GET", `/vaults/${vault.id}/changes?cursor=${cursor}&limit=200`);
        for (const i of page.items) {
          const at = items.findIndex((x) => x.id === i.id);
          if (at >= 0) items.splice(at, 1);
          if (!i.deleted && i.wrappedDek) items.push({ ...i, wrappedDek: i.wrappedDek });
        }
        for (const f of page.folders) {
          const at = folders.findIndex((x) => x.id === f.id);
          if (at >= 0) folders.splice(at, 1);
          if (!f.deleted && f.nameCt) folders.push({ ...f, nameCt: f.nameCt });
        }
        for (const t of page.templates) {
          const at = templates.findIndex((x) => x.id === t.id);
          if (at >= 0) templates.splice(at, 1);
          if (!t.deleted && t.definitionCt) templates.push({ ...t, definitionCt: t.definitionCt });
        }
        cursor = page.cursor;
        if (!page.hasMore) break;
      }
      const attachments = (await api<{ attachments: { id: string; keyVersion: number; wrappedKey: string; metaCt: string }[] }>("GET", `/vaults/${vault.id}/attachments`)).attachments;
      // Item history and the recycle bin hold ciphertext under the old key too; it must move to the new key.
      const extras = await api<{
        versions: { id: string; itemId: string; revision: number; keyVersion: number; wrappedDek: string }[];
        binnedFolders: { id: string; revision: number; nameCt: string }[];
      }>("GET", `/vaults/${vault.id}/rotation-extras`);
      folders.push(...extras.binnedFolders);
      // Shared folders and items keep their own keys; only those directly under the vault key are re-wrapped.
      const { scopes } = await api<{ scopes: { id: string; keyVersion: number; parentWrap: string }[] }>("GET", `/vaults/${vault.id}/scopes`);
      const { request } = await rotateVaultKey({
        vaultId: vault.id,
        meta: vault.meta,
        keys: vault.keys,
        items,
        folders,
        templates,
        attachments,
        versions: extras.versions,
        members: remaining.map((r) => ({ userId: r.userId, publicKey: keys.get(r.userId)! })),
        newKeyVersion: Math.max(...vault.keys.keys()) + 1,
        scopeKeys: scopes,
      });
      await api("POST", `/vaults/${vault.id}/rotate`, request);
      await reloadVaults();
      setNotice(`${m.email} was removed and the vault key was replaced.`);
      await refresh();
    } catch (err) {
      setError(removed ? `${msg(err)} Access was removed, but key rotation did not finish. Try removing again from the list or reload.` : msg(err));
    }
  }

  if (!members) return bare ? <p className="text-sm text-muted">Loading…</p> : null;
  const body = (
    <>
      <ErrorText error={error} />
      {notice && <Notice tone="ok" className="mb-3">{notice}</Notice>}
      <ul className="mb-4 divide-y divide-line text-sm">
        {members.map((m) => (
          <li key={m.userId} className="flex items-center justify-between gap-3 py-2">
            <span className="flex min-w-0 items-center gap-2.5">
              <Avatar name={m.email} size="sm" />
              <span className="truncate">
                {m.email} {m.owner && <Badge tone="brand">owner</Badge>}
              </span>
            </span>
            {!m.owner && (
              <Button variant="ghost" size="sm" onClick={() => remove(m)}>
                Remove
              </Button>
            )}
          </li>
        ))}
      </ul>

      {found ? (
        <div className="space-y-3 rounded-xl border border-warn/30 bg-warn-soft p-4 text-sm">
          <p>
            Share with <strong>{found.email}</strong>. Check this fingerprint with them over another channel:
          </p>
          <code className="block break-all rounded-lg bg-panel p-2.5 font-mono text-xs">{found.fp}</code>
          <KeyStatus changed={found.changed} known={found.known} />
          <div className="flex gap-2">
            <Button onClick={confirmShare}>It matches, share</Button>
            <Button variant="ghost" onClick={() => setFound(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={lookup} className="space-y-3">
          <Field name="email" type="email" label="Colleague's email" required />
          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1 text-sm">
              <span className="block font-medium">Access</span>
              <select value={level} onChange={(e) => setLevel(e.target.value)} className={inputClass}>
                {Object.entries(LEVELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-sm">
              <span className="block font-medium">Expires (optional)</span>
              <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} className={inputClass} />
            </label>
            <Button type="submit">Find</Button>
          </div>
        </form>
      )}
    </>
  );
  if (bare) return <div className="space-y-1">{body}</div>;
  return (
    <Card title="Sharing" icon={Share2}>
      {body}
    </Card>
  );
}
