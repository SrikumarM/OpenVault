"use client";

import { clsx } from "clsx";
import { useEffect, useState } from "react";
import { effectiveMinutes } from "@/lib/autolock";
import { useSession } from "@/lib/session";

/**
 * The signature of the signed-in app: a thin strip across the top that drains as the auto-lock approaches. Vault green
 * while there is time, brass in the last minute. It carries one fact (how long until the vault locks) and is announced
 * once, at the last minute, rather than every second.
 */
export function LockStrip() {
  const { autoLock } = useSession();
  const [left, setLeft] = useState<{ ms: number; total: number } | null>(null);

  useEffect(() => {
    const tick = () => {
      const at = autoLock.lockAt();
      const minutes = effectiveMinutes(autoLock.prefs, autoLock.policyMax);
      setLeft(at === null || minutes <= 0 ? null : { ms: Math.max(0, at - Date.now()), total: minutes * 60_000 });
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [autoLock]);

  if (!left) return null;
  const share = Math.min(1, left.ms / left.total);
  const late = left.ms <= 60_000;
  const s = Math.ceil(left.ms / 1000);
  return (
    <div
      role="progressbar"
      aria-label="Time until the vault locks"
      aria-valuemin={0}
      aria-valuemax={Math.round(left.total / 1000)}
      aria-valuenow={s}
      aria-valuetext={`${Math.floor(s / 60)} minutes ${s % 60} seconds until the vault locks`}
      title={`Locks in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} without activity`}
      className="h-[3px] w-full bg-line/60"
    >
      <div className={clsx("h-full origin-left transition-[width,background-color] duration-1000 ease-linear", late ? "bg-[rgb(var(--brass))]" : "bg-brand")} style={{ width: `${share * 100}%` }} />
    </div>
  );
}
