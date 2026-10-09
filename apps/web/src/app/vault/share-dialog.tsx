"use client";

import {
  decryptScopeTemplate,
  encryptScopeTemplate,
  fromB64u,
  newScopeKey,
  rewrapGoverned,
  scopeKid,
  sealScopeKeyFor,
  wrapScopeKey,
  type Governed,
  type OpenedVault,
} from "@pm/crypto";
import { Fingerprint, ShieldCheck, Trash2, UserPlus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useDialogs } from "@/components/dialogs";
import { Modal } from "@/components/modal";
import { Avatar, Badge, Button, ErrorText, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { effectiveTemplateId, subtreeIds, type VaultData } from "@/lib/items";

export interface ShareTarget {
  scopeType: "FOLDER" | "ITEM";
  scopeId: string;
  name: string;
}

interface Found {
  userId: string;
  email: string;
  publicKey: string;
  publicKeyFingerprint: string;
}

type GovernedReply = Governed & { parentKid: string; existing: { id: string; keyVersion: number } | null; templates: { templateId: string; definitionCt: string }[] };

const EXPIRY: [string, string][] = [
  ["", "Never"],
  ["1h", "In 1 hour"],
  ["1d", "In 1 day"],
  ["7d", "In 7 days"],
  ["custom", "On a date…"],
];
function expiryFrom(choice: string, date: string): string | undefined {
  const now = Date.now();
  if (choice === "1h") return new Date(now + 3600_000).toISOString();
  if (choice === "1d") return new Date(now + 86_400_000).toISOString();
  if (choice === "7d") return new Date(now + 7 * 86_400_000).toISOString();
  if (choice === "custom" && date) return new Date(`${date}T23:59:59`).toISOString();
  return undefined;
}
const msg = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : "That did not work");

/**
 * Sharing one folder or one item. Everything cryptographic happens here in the browser: the folder or item gets its
 * own key, what is inside is moved under it, and that key is sealed to each person after their fingerprint was checked.
 */
export function ShareDialog({ vault, data, target, onClose, onChanged }: { vault: OpenedVault; data: VaultData; target: ShareTarget; onClose: () => void; onChanged: () => Promise<void> }) {
  const { confirm } = useDialogs();
  const scope = data.scopes.get(target.scopeId) ?? null;
  const [found, setFound] = useState<Found | null>(null);
  const [level, setLevel] = useState<"read" | "edit">("read");
  const [expiry, setExpiry] = useState("");
  const [date, setDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const what = target.scopeType === "FOLDER" ? "folder" : "item";

  async function run(f: () => Promise<void>, done?: string) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await f();
      await onChanged();
      if (done) setNote(done);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  }

  const governed = () => api<GovernedReply>("GET", `/vaults/${vault.id}/governed?scopeType=${target.scopeType}&scopeId=${target.scopeId}`);
  const parentKey = (kid: string) => {
    const k = data.ring.get(kid);
    if (!k) throw new Error("The key above this " + what + " is not available here");
    return k;
  };

  /** Templates the recipients need to show the fields of items here (they cannot read the vault's own copies). */
  function templateIds(): string[] {
    const ids = new Set<string>();
    if (target.scopeType === "ITEM") {
      const t = data.items.get(target.scopeId)?.templateId;
      if (t) ids.add(t);
    } else {
      const inside = subtreeIds(data.folders, target.scopeId);
      for (const i of data.items.values()) if (i.folderId && inside.has(i.folderId) && i.templateId) ids.add(i.templateId);
      for (const f of data.folders.values()) if (inside.has(f.id) && f.templateId) ids.add(f.templateId);
      const eff = effectiveTemplateId(data.folders, vault.templateId, target.scopeId);
      if (eff) ids.add(eff);
    }
    return [...ids].filter((id) => data.templates.has(id));
  }

  async function lookup(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email") ?? "").trim();
    setError(null);
    setNote(null);
    try {
      setFound(await api<Found>("GET", `/users/lookup?email=${encodeURIComponent(email)}`));
    } catch (err) {
      setFound(null);
      setError(err instanceof ApiError && err.status === 404 ? "No colleague with that address." : msg(err));
    }
  }

  const share = (who: Found) =>
    run(async () => {
      const expiresAt = expiryFrom(expiry, date);
      if (scope) {
        const kid = scopeKid(scope.id, scope.keyVersion);
        const key = data.ring.get(kid);
        if (!key) throw new Error("The key of this share is not available here");
        await api("POST", `/scopes/${scope.id}/members`, {
          userId: who.userId,
          envelope: await sealScopeKeyFor(scope.id, scope.keyVersion, key, fromB64u(who.publicKey)),
          publicKeyFingerprint: who.publicKeyFingerprint,
          level,
          ...(expiresAt ? { expiresAt } : {}),
        });
        return;
      }
      // First share: a new key for this folder or item, and everything inside moved under it.
      const g = await governed();
      const id = crypto.randomUUID();
      const key = newScopeKey();
      const kid = scopeKid(id, 1);
      await api("POST", `/vaults/${vault.id}/scopes`, {
        id,
        scopeType: target.scopeType,
        scopeId: target.scopeId,
        parentWrap: await wrapScopeKey(parentKey(g.parentKid), g.parentKid, id, 1, key),
        rewrap: await rewrapGoverned(data.ring, g, key, kid),
        templates: await Promise.all(templateIds().map(async (t) => ({ templateId: t, definitionCt: await encryptScopeTemplate(key, id, 1, t, data.templates.get(t)!.def) }))),
        recipients: [{ userId: who.userId, envelope: await sealScopeKeyFor(id, 1, key, fromB64u(who.publicKey)), publicKeyFingerprint: who.publicKeyFingerprint, level, ...(expiresAt ? { expiresAt } : {}) }],
      });
    }, `Shared with ${who.email}.`).then(() => setFound(null));

  const change = (userId: string, patch: { level?: "read" | "edit"; expiresAt?: string | null }) => run(() => api("PATCH", `/scopes/${scope!.id}/members/${userId}`, patch), "Saved.");

  /** Removes a person, then replaces the key so the copy they had stops opening anything new. */
  async function remove(userId: string, email: string) {
    if (!scope) return;
    if (!(await confirm({ title: `Remove ${email}?`, message: "They lose access at once. What they already saw cannot be taken back; anything new is protected by a fresh key.", confirmLabel: "Remove", destructive: true }))) return;
    const last = scope.members.every((m) => m.userId === userId);
    await run(async () => {
      await api("DELETE", `/scopes/${scope.id}/members/${userId}`);
      const g = await governed();
      if (last) {
        // Nobody else has it: stop sharing altogether, everything goes back under the vault's key.
        await api("DELETE", `/scopes/${scope.id}`, { rewrap: await rewrapGoverned(data.ring, g, parentKey(g.parentKid), g.parentKid) });
        return;
      }
      const v = scope.keyVersion + 1;
      const key = newScopeKey();
      const kid = scopeKid(scope.id, v);
      const remaining = scope.members.filter((m) => m.userId !== userId);
      const envelopes = await Promise.all(
        remaining.map(async (m) => {
          const who = await api<Found>("GET", `/users/lookup?email=${encodeURIComponent(m.email)}`);
          return { userId: m.userId, envelope: await sealScopeKeyFor(scope.id, v, key, fromB64u(who.publicKey)) };
        }),
      );
      const templates = await Promise.all(g.templates.map(async (t) => ({ templateId: t.templateId, definitionCt: await encryptScopeTemplate(key, scope.id, v, t.templateId, await decryptScopeTemplate(data.ring, scope.id, t.templateId, t.definitionCt)) })));
      await api("POST", `/scopes/${scope.id}/rotate`, {
        newKeyVersion: v,
        parentWrap: await wrapScopeKey(parentKey(g.parentKid), g.parentKid, scope.id, v, key),
        envelopes,
        rewrap: await rewrapGoverned(data.ring, g, key, kid),
        templates,
      });
    }, last ? `${email} was removed; the ${what} is no longer shared.` : `${email} was removed and the ${what}'s key was replaced.`);
  }

  async function stop() {
    if (!scope) return;
    if (!(await confirm({ title: `Stop sharing "${target.name}"?`, message: "Everyone loses access at once. Everything inside goes back under your vault's key.", confirmLabel: "Stop sharing", destructive: true }))) return;
    await run(async () => {
      const g = await governed();
      await api("DELETE", `/scopes/${scope.id}`, { rewrap: await rewrapGoverned(data.ring, g, parentKey(g.parentKid), g.parentKid) });
    });
    onClose();
  }

  return (
    <Modal title={`Share ${what} "${target.name}"`} description={`People you add can open this ${what}${target.scopeType === "FOLDER" ? " and everything in it" : ""}, nothing else in your vault.`} size="lg" onClose={onClose}>
      <div className="space-y-5">
        <ErrorText error={error} />
        {note && (
          <p role="status" className="rounded-lg border border-ok/30 bg-ok-soft px-3 py-2 text-sm">
            {note}
          </p>
        )}

        <section aria-label="People with access" className="space-y-2">
          <h3 className="text-sm font-semibold">People with access</h3>
          {!scope || scope.members.length === 0 ? (
            <p className="text-sm text-muted">Only you, for now.</p>
          ) : (
            <ul className="divide-y divide-line rounded-xl border border-line">
              {scope.members.map((m) => (
                <li key={m.userId} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                  <Avatar name={m.email} size="sm" />
                  <span className="min-w-0 flex-1 truncate text-sm">{m.email}</span>
                  <select aria-label={`Access of ${m.email}`} value={m.level} disabled={busy} onChange={(e) => void change(m.userId, { level: e.target.value as "read" | "edit" })} className={inputClass + " !w-auto !py-1 text-xs"}>
                    <option value="read">Read only</option>
                    <option value="edit">Read and edit</option>
                  </select>
                  <input
                    type="date"
                    aria-label={`Access of ${m.email} ends on`}
                    defaultValue={m.expiresAt ? m.expiresAt.slice(0, 10) : ""}
                    disabled={busy}
                    onChange={(e) => void change(m.userId, { expiresAt: e.target.value ? new Date(`${e.target.value}T23:59:59`).toISOString() : null })}
                    className={inputClass + " !w-auto !py-1 text-xs"}
                  />
                  <Button variant="ghost" size="sm" icon={Trash2} disabled={busy} onClick={() => void remove(m.userId, m.email)} aria-label={`Remove ${m.email}`}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-label="Add a person" className="space-y-3 rounded-xl border border-line bg-raised/50 p-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <UserPlus className="h-4 w-4 text-brand" aria-hidden /> Add a person
          </h3>
          {found ? (
            <div className="space-y-3">
              <p className="text-sm">
                Share with <strong>{found.email}</strong>. Check this fingerprint with them through another channel:
              </p>
              <code className="flex items-center gap-2 break-all rounded-lg border border-line bg-panel p-2.5 font-mono text-xs">
                <Fingerprint className="h-4 w-4 shrink-0 text-brand" aria-hidden />
                {found.publicKeyFingerprint}
              </code>
              <div className="flex flex-wrap items-end gap-3">
                <label className="space-y-1 text-sm">
                  <span className="block font-medium">Access</span>
                  <select aria-label="Access level" value={level} onChange={(e) => setLevel(e.target.value as "read" | "edit")} className={inputClass + " !w-auto"}>
                    <option value="read">Read only</option>
                    <option value="edit">Read and edit</option>
                  </select>
                </label>
                <label className="space-y-1 text-sm">
                  <span className="block font-medium">Access ends</span>
                  <select aria-label="Access ends" value={expiry} onChange={(e) => setExpiry(e.target.value)} className={inputClass + " !w-auto"}>
                    {EXPIRY.map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                {expiry === "custom" && (
                  <label className="space-y-1 text-sm">
                    <span className="block font-medium">Date</span>
                    <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={inputClass + " !w-auto"} />
                  </label>
                )}
              </div>
              <div className="flex gap-2">
                <Button icon={ShieldCheck} loading={busy} onClick={() => void share(found)}>
                  It matches, share
                </Button>
                <Button variant="ghost" onClick={() => setFound(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <form onSubmit={lookup} className="flex flex-wrap items-end gap-2">
              <label className="min-w-56 flex-1 space-y-1 text-sm">
                <span className="block font-medium">Colleague&apos;s email</span>
                <input name="email" type="email" required className={inputClass} />
              </label>
              <Button type="submit" variant="soft">
                Find
              </Button>
            </form>
          )}
          <p className="text-xs text-muted">Read only: they can see and copy. Read and edit: they can also change items{target.scopeType === "FOLDER" ? " and add new ones" : ""}. Nobody you add can delete, erase or share it further.</p>
        </section>

        {scope && (
          <div className="flex justify-end border-t border-line pt-4">
            <Button variant="danger" icon={Trash2} disabled={busy} onClick={() => void stop()}>
              Stop sharing
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}
