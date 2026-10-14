"use client";

import { EyeOff, Timer } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Button, Card, ErrorText, Notice, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { AUTOLOCK_MINUTES, HIDDEN_MINUTES } from "@/lib/autolock";
import { useSession } from "@/lib/session";
import { CANCELLED, useStepUp } from "@/lib/step-up";

const label = (m: number) => (m === 0 ? "Never" : m < 1 ? `${Math.round(m * 60)} seconds` : m === 1 ? "1 minute" : m === 60 ? "1 hour" : `${m} minutes`);

/**
 * The vault's keys exist only in this tab's memory. Auto-lock removes them after a quiet period, so a forgotten tab on
 * a shared or stolen computer cannot be read. Your choice is stored on this device; an organization may cap it.
 */
export function AutoLockCard() {
  const { autoLock } = useSession();
  const { prefs, setPrefs, policyMax, backgroundMax } = autoLock;
  const forced = backgroundMax !== null;
  // with the organization's rule: always on, at most its minutes
  const hiddenOn = forced || prefs.lockWhenHidden;
  const hiddenValue = forced ? Math.min(prefs.lockWhenHidden ? prefs.hiddenMinutes : backgroundMax, backgroundMax) : prefs.hiddenMinutes;
  const hiddenChoices = [...new Set([...HIDDEN_MINUTES, prefs.hiddenMinutes, ...(forced ? [backgroundMax] : [])])].filter((m) => !forced || m <= backgroundMax).sort((a, b) => a - b);

  // Offer what the organization allows, plus whatever is stored now so the select never shows a wrong value.
  const base = [...(policyMax === null ? [0] : []), ...AUTOLOCK_MINUTES.filter((m) => policyMax === null || m <= policyMax)];
  const options = (base.includes(prefs.minutes) ? base : [...base, prefs.minutes]).sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));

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
            <input type="checkbox" className="h-4 w-4 accent-brand" checked={hiddenOn} disabled={forced} onChange={(e) => setPrefs({ ...prefs, lockWhenHidden: e.target.checked })} />
            Also lock when this tab has been in the background for
          </label>
          <select
            aria-label="Background time before locking"
            value={hiddenValue}
            disabled={!hiddenOn}
            onChange={(e) => setPrefs({ ...prefs, lockWhenHidden: true, hiddenMinutes: Number(e.target.value) })}
            className={inputClass + " !w-auto"}
          >
            {hiddenChoices.map((m) => (
              <option key={m} value={m}>
                {label(m)}
              </option>
            ))}
          </select>
        </div>
        {forced && (
          <p className="text-xs text-muted">
            Your organization locks every tab that has been in the background for {label(backgroundMax)}. You can choose a shorter time.
          </p>
        )}
        <p className="text-xs text-muted">You get a 30 second warning before the vault locks, and any click or key press keeps it open.</p>
      </div>

    </Card>
  );
}

/**
 * The organization's background lock (Settings → Security): the personal "Also lock when this tab has been in the
 * background" switched on for everyone, at most this long. People may still choose a shorter time.
 */
export function BackgroundLockPolicy() {
  const { autoLock } = useSession();
  const { backgroundMax, reloadPolicy } = autoLock;
  const { run } = useStepUp();
  const [on, setOn] = useState(backgroundMax !== null);
  const [minutes, setMinutes] = useState(backgroundMax ?? 5);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // the policy arrives with the unlock; follow it when it does (or changes)
  useEffect(() => {
    setOn(backgroundMax !== null);
    if (backgroundMax !== null) setMinutes(backgroundMax);
  }, [backgroundMax]);
  const choices = [...new Set([...AUTOLOCK_MINUTES, minutes])].sort((a, b) => a - b);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const value = on ? minutes : 0;
      if ((await run(() => api("PUT", "/settings/security.background_lock_minutes", { value }))) === CANCELLED) return;
      await reloadPolicy();
      setNotice(on ? `Every tab now locks after ${label(minutes)} in the background, for everyone.` : "Each person decides about locking tabs in the background again.");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the background lock");
    }
  }

  return (
    <Card title="Background lock" icon={EyeOff}>
      <form onSubmit={save} className="space-y-4">
        <p className="text-sm text-muted">Applies to everyone in the organization. People can choose a shorter time in their Preferences, but not a longer one, and cannot turn it off.</p>
        <ErrorText error={error} />
        {notice && <Notice tone="ok">{notice}</Notice>}
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label className="flex items-center gap-2">
            <input type="checkbox" className="h-4 w-4 accent-brand" checked={on} onChange={(e) => setOn(e.target.checked)} />
            Lock every tab that has been in the background for
          </label>
          <select aria-label="Background time before locking, for everyone" value={minutes} disabled={!on} onChange={(e) => setMinutes(Number(e.target.value))} className={inputClass + " !w-auto"}>
            {choices.map((m) => (
              <option key={m} value={m}>
                {label(m)}
              </option>
            ))}
          </select>
        </div>
        <p className="text-xs text-muted">Unchecked: each person decides in Settings → Preferences → Auto-lock. Everyone gets the change the next time their vault unlocks.</p>
        <Button type="submit">Save background lock</Button>
      </form>
    </Card>
  );
}

/** The organization's cap on everyone's auto-lock (Settings → Security). */
export function AutoLockLimit() {
  const { autoLock } = useSession();
  const { policyMax, reloadPolicy } = autoLock;
  const { run } = useStepUp();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function saveLimit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    setNotice(null);
    try {
      const v = Number(f.get("limit"));
      if ((await run(() => api("PUT", "/settings/security", { maxIdleLockMinutes: v > 0 ? v : null }))) === CANCELLED) return;
      await reloadPolicy();
      setNotice(v > 0 ? `Nobody can choose a longer auto-lock than ${label(v)} now.` : "The organization no longer limits the auto-lock.");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the limit");
    }
  }

  return (
    <Card title="Auto-lock limit" icon={Timer}>
      <form onSubmit={saveLimit} className="space-y-3">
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
        <Button type="submit">Save limit</Button>
      </form>
    </Card>
  );
}
