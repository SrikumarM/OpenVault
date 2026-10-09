"use client";

import { clsx } from "clsx";
import { Users, Vault as VaultIcon } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useSession } from "@/lib/session";

/**
 * Shown only when a colleague shared a whole vault with you: your own vault, and below it the shared ones. Everyone owns exactly one vault, so there
 * is nothing to create or switch between beyond this.
 */
export function VaultNav() {
  const router = useRouter();
  const path = usePathname();
  const { vaults, activeVault, setActiveVault } = useSession();
  const mine = vaults.find((v) => v.owner !== false);
  const shared = vaults.filter((v) => v.owner === false);
  // With nothing shared with you, "Vault" in the menu is all there is to it.
  if (shared.length === 0) return null;

  const open = (id: string) => {
    setActiveVault(id);
    if (path !== "/vault") router.push("/vault");
  };
  const on = (id: string) => path === "/vault" && activeVault?.id === id;

  return (
    <div aria-label="Vaults" role="group" className="space-y-0.5 px-3 pb-2">
      {mine && (
        <button
          type="button"
          aria-current={on(mine.id) ? "page" : undefined}
          onClick={() => open(mine.id)}
          className={clsx("flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13.5px] font-medium transition", on(mine.id) ? "bg-brand-soft text-brand" : "text-ink hover:bg-raised")}
        >
          <VaultIcon className="h-4 w-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{mine.meta.name}</span>
        </button>
      )}
      {shared.length > 0 && (
        <>
          <p className="px-3 pb-0.5 pt-2 text-[11px] font-semibold text-muted">Shared with me</p>
          {shared.map((v) => (
            <button
              key={v.id}
              type="button"
              aria-current={on(v.id) ? "page" : undefined}
              title={v.ownerEmail ? `Shared by ${v.ownerEmail}` : undefined}
              onClick={() => open(v.id)}
              className={clsx("flex w-full items-center gap-2.5 rounded-lg px-3 py-1.5 text-left text-[13px] transition", on(v.id) ? "bg-brand-soft font-medium text-brand" : "text-ink hover:bg-raised")}
            >
              <Users className="h-4 w-4 shrink-0 text-muted" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{v.meta.name}</span>
                {v.ownerEmail && <span className="block truncate text-[11px] text-muted">{v.ownerEmail}</span>}
              </span>
            </button>
          ))}
        </>
      )}
    </div>
  );
}
