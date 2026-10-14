"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";

/** What this device does when you stop using it. Stored on this device only. */
export interface AutoLockPrefs {
  /** Minutes of no activity before the vault locks. 0 = never (only if the organization allows it). */
  minutes: number;
  /** Also lock when the tab has been in the background for `hiddenMinutes`. */
  lockWhenHidden: boolean;
  hiddenMinutes: number;
}

export const DEFAULT_AUTOLOCK: AutoLockPrefs = { minutes: 5, lockWhenHidden: false, hiddenMinutes: 1 };
export const AUTOLOCK_MINUTES = [1, 5, 15, 30, 60] as const;
export const HIDDEN_MINUTES = [1, 5, 15] as const;
/** Why the vault locked by itself, so the unlock screen can say so. */
export type LockReason = { why: "idle"; minutes: number } | { why: "hidden" } | { why: "manual" };

/** How long before locking the warning appears. */
export const WARN_SECONDS = 30;
const KEY = "pm.autolock";

export function loadAutoLock(): AutoLockPrefs {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<AutoLockPrefs>;
      const minutes = typeof p.minutes === "number" && p.minutes >= 0 && p.minutes <= 1440 ? p.minutes : DEFAULT_AUTOLOCK.minutes;
      const hiddenMinutes = typeof p.hiddenMinutes === "number" && p.hiddenMinutes > 0 && p.hiddenMinutes <= 1440 ? p.hiddenMinutes : DEFAULT_AUTOLOCK.hiddenMinutes;
      return { minutes, lockWhenHidden: !!p.lockWhenHidden, hiddenMinutes };
    }
  } catch {
    /* storage unavailable: the default is fine */
  }
  return DEFAULT_AUTOLOCK;
}

function saveAutoLock(p: AutoLockPrefs): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* ignore */
  }
}

/** Minutes the browser actually waits: your choice, but never more than the organization allows. 0 means never lock. */
export function effectiveMinutes(p: AutoLockPrefs, orgMax: number | null): number {
  const mine = p.minutes > 0 ? p.minutes : Infinity;
  const m = Math.min(mine, orgMax ?? Infinity);
  return Number.isFinite(m) ? m : 0;
}

export interface AutoLock {
  prefs: AutoLockPrefs;
  setPrefs(p: AutoLockPrefs): void;
  /** The organization's upper limit in minutes, or null. */
  policyMax: number | null;
  /** The organization locks tabs that were in the background this long (minutes), for everyone; or null. */
  backgroundMax: number | null;
  reloadPolicy(): Promise<void>;
  /** Seconds until the vault locks, once it is close; otherwise null. */
  warning: number | null;
  /** Counts as activity: resets the idle timer and dismisses the warning. */
  stay(): void;
  /** When the vault will lock if nothing happens (epoch ms), or null when it never locks by itself. Read it on a timer. */
  lockAt(): number | null;
}

/**
 * How long a tab may stay in the background before it locks: the person's choice, but never longer than the
 * organization's (which also turns it on for everyone). Null: never by itself.
 */
export function effectiveHiddenMinutes(p: AutoLockPrefs, orgMax: number | null): number | null {
  const own = p.lockWhenHidden ? p.hiddenMinutes : null;
  if (orgMax === null || orgMax <= 0) return own;
  return own === null ? orgMax : Math.min(own, orgMax);
}

/** Idle and background locking. The keys live only in this tab's memory, so locking is a browser-side decision. */
export function useAutoLock(unlocked: boolean, lock: (reason: LockReason) => void): AutoLock {
  const [prefs, setPrefsState] = useState<AutoLockPrefs>(DEFAULT_AUTOLOCK);
  const [policyMax, setPolicyMax] = useState<number | null>(null);
  const [backgroundMax, setBackgroundMax] = useState<number | null>(null);
  const backgroundRef = useRef(backgroundMax);
  backgroundRef.current = backgroundMax;
  const [warning, setWarning] = useState<number | null>(null);
  const prefsRef = useRef(prefs);
  const policyRef = useRef(policyMax);
  const last = useRef(Date.now());
  const hiddenSince = useRef<number | null>(null);
  prefsRef.current = prefs;
  policyRef.current = policyMax;

  useEffect(() => setPrefsState(loadAutoLock()), []);

  const reloadPolicy = useCallback(async () => {
    try {
      const p = await api<{ maxIdleLockMinutes: number | null; backgroundLockMinutes?: number | null }>("GET", "/policy");
      setPolicyMax(p.maxIdleLockMinutes);
      setBackgroundMax(p.backgroundLockMinutes ?? null);
    } catch {
      /* keep what we had */
    }
  }, []);
  useEffect(() => {
    if (unlocked) void reloadPolicy();
  }, [unlocked, reloadPolicy]);

  const stay = useCallback(() => {
    last.current = Date.now();
    setWarning(null);
  }, []);
  const setPrefs = useCallback(
    (p: AutoLockPrefs) => {
      setPrefsState(p);
      saveAutoLock(p);
      stay();
    },
    [stay],
  );

  useEffect(() => {
    if (!unlocked) {
      setWarning(null);
      return;
    }
    last.current = Date.now();
    const bump = () => {
      last.current = Date.now();
      setWarning((w) => (w === null ? w : null));
    };
    const hiddenTooLong = (now: number) => {
      const m = effectiveHiddenMinutes(prefsRef.current, backgroundRef.current);
      return m !== null && hiddenSince.current !== null && now - hiddenSince.current >= m * 60_000;
    };
    const onVisibility = () => {
      if (document.hidden) hiddenSince.current = Date.now();
      else {
        const tooLong = hiddenTooLong(Date.now());
        hiddenSince.current = null;
        if (tooLong) lock({ why: "hidden" });
        else bump();
      }
    };
    const tick = setInterval(() => {
      const now = Date.now();
      if (hiddenTooLong(now)) return lock({ why: "hidden" });
      const m = effectiveMinutes(prefsRef.current, policyRef.current);
      if (m <= 0) return setWarning(null);
      const left = m * 60_000 - (now - last.current);
      if (left <= 0) return lock({ why: "idle", minutes: m });
      setWarning(left <= WARN_SECONDS * 1000 ? Math.ceil(left / 1000) : null);
    }, 1000);
    const events = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
    events.forEach((e) => window.addEventListener(e, bump, { passive: true }));
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(tick);
      events.forEach((e) => window.removeEventListener(e, bump));
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [unlocked, lock]);

  const lockAt = useCallback(() => {
    const m = effectiveMinutes(prefsRef.current, policyRef.current);
    return unlocked && m > 0 ? last.current + m * 60_000 : null;
  }, [unlocked]);

  return { prefs, setPrefs, policyMax, backgroundMax, reloadPolicy, warning, stay, lockAt };
}
