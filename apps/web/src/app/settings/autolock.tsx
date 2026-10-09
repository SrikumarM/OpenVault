"use client";

import { deriveLoginAuthKey, type LoginKeys } from "@pm/crypto";
import { Timer } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button, Card, ErrorText, Field, Notice, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { AUTOLOCK_MINUTES, HIDDEN_MINUTES } from "@/lib/autolock";
import { useSession } from "@/lib/session";

async function stepUp(password: string): Promise<void> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  await api("POST", "/auth/step-up", { authKey: await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams) });
}

const label = (m: number) => (m === 0 ? "Never" : m < 1 ? `${Math.round(m * 60)} seconds` : m === 1 ? "1 minute" : m === 60 ? "1 hour" : `${m} minutes`);

/**
 * The vault's keys exist only in this tab's memory. Auto-lock removes them after a quiet period, so a forgotten tab on
 * a shared or stolen computer cannot be read. Your choice is stored on this device; an organization may cap it.
 */
export function AutoLockCard({ canAdmin }: { canAdmin: boolean }) {
  const { autoLock } = useSession();
  const { prefs, setPrefs, policyMax, reloadPolicy } = autoLock;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Offer what the organization allows, plus whatever is stored now so the select never shows a wrong value.
  const base = [...(policyMax === null ? [0] : []), ...AUTOLOCK_MINUTES.filter((m) => policyMax === null || m <= policyMax)];
  const options = (base.includes(prefs.minutes) ? base : [...base, prefs.minutes]).sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));

  async function saveLimit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    setNotice(null);
    try {
      await stepUp(String(f.get("password")));
      const v = Number(f.get("limit"));
      await api("PUT", "/settings/security", { maxIdleLockMinutes: v > 0 ? v : null });
      await reloadPolicy();
      setNotice(v > 0 ? `Nobody can choose a longer auto-lock than ${label(v)} now.` : "The organization no longer limits the auto-lock.");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the limit");
    }
  }

  return (
    <Card title="Auto-lock" icon={Timer}>
      <p className="mb-4 text-sm text-muted">Locking removes your keys from this tab. You unlock again with your vault passphrase or a passkey; you stay signed in.</p>
      <div className="space-y-4">
        <label className="block max-w-sm space-y-1.5">
          <span className="text-sm font-medium">Lock the vault after</span>
          <select value={prefs.minutes} onChange={(e) => setPrefs({ ...prefs, minutes: Number(e.target.value) })} className={inputClass}>
            {options.map((m) => (
              <option key={m} value={m}>
                {label(m)} without activity
              </option>
            ))}
          </select>
          {policyMax !== null && <span className="block text-xs text-muted">Your organization does not allow more than {label(policyMax)}.</span>}
        </label>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label className="flex items-center gap-2">
            <input type="checkbox" className="h-4 w-4 accent-brand" checked={prefs.lockWhenHidden} onChange={(e) => setPrefs({ ...prefs, lockWhenHidden: e.target.checked })} />
            Also lock when this tab has been in the background for
          </label>
          <select aria-label="Background time before locking" value={prefs.hiddenMinutes} disabled={!prefs.lockWhenHidden} onChange={(e) => setPrefs({ ...prefs, hiddenMinutes: Number(e.target.value) })} className={inputClass + " !w-auto"}>
            {[...new Set([...HIDDEN_MINUTES, prefs.hiddenMinutes])].sort((a, b) => a - b).map((m) => (
              <option key={m} value={m}>
                {label(m)}
              </option>
            ))}
          </select>
        </div>
        <p className="text-xs text-muted">You get a 30 second warning before the vault locks, and any click or key press keeps it open.</p>
      </div>

      {canAdmin && (
        <form onSubmit={saveLimit} className="mt-6 space-y-3 border-t border-line pt-5">
          <h3 className="text-sm font-semibold">Organization limit</h3>
          <ErrorText error={error} />
          {notice && <Notice tone="ok">{notice}</Notice>}
          <label className="block max-w-sm space-y-1.5">
            <span className="text-sm font-medium">Longest auto-lock anyone may choose</span>
            <select name="limit" defaultValue={policyMax ?? 0} key={policyMax ?? 0} className={inputClass}>
              <option value={0}>No limit</option>
              {AUTOLOCK_MINUTES.map((m) => (
                <option key={m} value={m}>
                  {label(m)}
                </option>
              ))}
            </select>
          </label>
          <Field name="password" type="password" label="Confirm with account password (auto-lock limit)" required autoComplete="current-password" />
          <Button type="submit">Save limit</Button>
        </form>
      )}
    </Card>
  );
}
