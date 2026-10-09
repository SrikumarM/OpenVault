"use client";

import { createVault } from "@pm/crypto";
import { Plus, Users, Vault as VaultIcon, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { Button, ErrorText } from "./ui";

/** Pick which vault the app works in, or start a new one. Like having several KeePass databases. */
export function VaultSwitcher() {
  const router = useRouter();
  const { vaults, activeVault, setActiveVault, account, reloadVaults } = useSession();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<"personal" | "shared">("personal");
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", esc);
    nameRef.current?.focus();
    return () => document.removeEventListener("keydown", esc);
  }, [open]);

  if (!activeVault || !account) return null;

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get("name") ?? "").trim();
    if (!name) return setError("Give the vault a name.");
    setBusy(true);
    setError(null);
    try {
      const id = crypto.randomUUID();
      const made = await createVault(id, account!.publicKey, { name });
      await api("POST", "/vaults", made.request);
      await reloadVaults();
      setActiveVault(id);
      setOpen(false);
      setKind("personal");
      router.push("/vault"); // in-app navigation keeps the keys in memory
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the vault");
    } finally {
      setBusy(false);
    }
  }

  const label = (v: (typeof vaults)[number]) => `${v.meta.name}${v.owner === false ? " · shared with you" : (v.members ?? 1) > 1 ? ` · shared (${v.members})` : ""}`;
  return (
    <div className="px-3 pb-2">
      <div className="rounded-xl border border-line bg-raised p-2.5">
        <label className="block">
          <span className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
            <VaultIcon className="h-3.5 w-3.5" aria-hidden /> Vault
          </span>
          <select
            aria-label="Active vault"
            value={activeVault.id}
            onChange={(e) => {
              setActiveVault(e.target.value);
              router.push("/vault");
            }}
            className="w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 text-sm font-medium focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15"
          >
            {vaults.map((v) => (
              <option key={v.id} value={v.id}>
                {label(v)}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={() => setOpen(true)} className="mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-brand/40 px-2.5 py-1.5 text-sm font-medium text-brand transition hover:bg-brand-soft">
          <Plus className="h-4 w-4" aria-hidden /> New vault
        </button>
      </div>

      {open && (
        <div className="fixed inset-0 z-50 grid place-items-center p-4">
          <div className="absolute inset-0 animate-fade-in bg-ink/40 backdrop-blur-sm" onClick={() => setOpen(false)} aria-hidden />
          <form onSubmit={create} role="dialog" aria-modal="true" aria-label="Create a vault" className="relative w-full max-w-md animate-pop-in space-y-4 rounded-2xl border border-line bg-panel p-6 shadow-lift">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold">Create a vault</h2>
                <p className="text-sm text-muted">Each vault has its own key. Keep work and personal logins apart, or share one with a team.</p>
              </div>
              <button type="button" aria-label="Close" onClick={() => setOpen(false)} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-brand-soft hover:text-brand">
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Name of the new vault</span>
              <input
                ref={nameRef}
                name="name"
                required
                maxLength={60}
                autoComplete="off"
                placeholder="Work, Family, Servers…"
                className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm shadow-sm focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15"
              />
            </label>
            <fieldset className="space-y-2">
              <legend className="mb-1 text-sm font-medium">Who is it for?</legend>
              {(
                [
                  ["personal", "Just me", "Only you can open it. You can share it later."],
                  ["shared", "A team or other people", "You will add people right after it is created."],
                ] as const
              ).map(([k, title, text]) => (
                <label key={k} className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition ${kind === k ? "border-brand bg-brand-soft" : "border-line hover:border-brand/40"}`}>
                  <input type="radio" name="kind" className="mt-1 accent-brand" checked={kind === k} onChange={() => setKind(k)} />
                  <span className="text-sm">
                    <span className="flex items-center gap-1.5 font-medium">
                      {k === "shared" && <Users className="h-4 w-4 text-brand" aria-hidden />}
                      {title}
                    </span>
                    <span className="block text-muted">{text}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <ErrorText error={error} />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" loading={busy}>
                Create vault
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

