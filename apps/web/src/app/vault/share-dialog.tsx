"use client";

import type { OpenedVault } from "@pm/crypto";
import { Fingerprint, ShieldCheck, Trash2, UserPlus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useDialogs } from "@/components/dialogs";
import { KeyStatus, useKeyCheck } from "@/components/key-check";
import { Modal } from "@/components/modal";
import { Avatar, Button, ErrorText, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import type { VaultData } from "@/lib/items";
import { pinKeys } from "@/lib/key-pins";
import { addToScope, checkFound, lookupRecipient, removeFromScope, shareFirst, stopSharing, type Recipient, type ShareTarget as Target } from "@/lib/scope-share";
import { useSession } from "@/lib/session";

export interface ShareTarget extends Target {
  name: string;
}

/** With the fingerprint worked out in this browser; the server's label for it is never shown. */
type Found = Recipient & { fp: string; changed: boolean; known: boolean };

const EXPIRY: [string, string][] = [
  ["", "Never"],
  ["1h", "In 1 hour"],
  ["1d", "In 1 day"],
  ["7d", "In 7 days"],
  ["custom", "On a date…"],
];
export function expiryFrom(choice: string, date: string): string | undefined {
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
  const { account } = useSession();
  const keyCheck = useKeyCheck();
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

  async function lookup(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email") ?? "").trim();
    setError(null);
    setNote(null);
    try {
      if (!account) return;
      setFound(await checkFound(account.accountKey, await lookupRecipient(email)));
    } catch (err) {
      setFound(null);
      setError(err instanceof ApiError && err.status === 404 ? "No colleague with that address." : msg(err));
    }
  }

  const share = (who: Found) =>
    run(async () => {
      if (!account) throw new Error("Unlock your vault first");
      // "It matches" is the check: remember it, so removals later need not ask about them again.
      await pinKeys(account.accountKey, { [who.userId]: who.fp });
      const expiresAt = expiryFrom(expiry, date);
      // Already shared: the key sealed to one more person. First share: a new key, everything inside moved under it.
      if (scope) await addToScope(data, scope, who, level, expiresAt);
      else await shareFirst(vault, data, target, [{ who, level, expiresAt }]);
    }, `Shared with ${who.email}.`).then(() => setFound(null));

  const change = (userId: string, patch: { level?: "read" | "edit"; expiresAt?: string | null }) => run(() => api("PATCH", `/scopes/${scope!.id}/members/${userId}`, patch), "Saved.");

  /** Removes a person, then replaces the key so the copy they had stops opening anything new. */
  async function remove(userId: string, email: string) {
    if (!scope || !keyCheck) return;
    if (!(await confirm({ title: `Remove ${email}?`, message: "They lose access at once. What they already saw cannot be taken back; anything new is protected by a fresh key.", confirmLabel: "Remove", destructive: true }))) return;
    const last = scope.members.every((m) => m.userId === userId);
    await run(async () => {
      await removeFromScope(vault, data, scope, userId, await keyCheck());
    }, last ? `${email} was removed; the ${what} is no longer shared.` : `${email} was removed and the ${what}'s key was replaced.`);
  }

  async function stop() {
    if (!scope) return;
    if (!(await confirm({ title: `Stop sharing "${target.name}"?`, message: "Everyone loses access at once. Everything inside goes back under your vault's key.", confirmLabel: "Stop sharing", destructive: true }))) return;
    await run(() => stopSharing(vault, data, scope));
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
                {found.fp}
              </code>
              <KeyStatus changed={found.changed} known={found.known} />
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
