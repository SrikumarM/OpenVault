"use client";

import { clsx } from "clsx";
import { CornerDownLeft, Dices, FileKey2, Fingerprint, LayoutTemplate, Lock, LogOut, Plus, Search, Vault as VaultIcon, type LucideIcon } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { loadVaultData, subtitleOf, type VaultData } from "@/lib/items";
import { useManifest, type ManifestNode } from "@/lib/manifest";
import { useSession } from "@/lib/session";

interface Entry {
  id: string;
  group: "Items" | "Vaults" | "Go to" | "Do";
  label: string;
  hint?: string;
  icon: LucideIcon;
  run: () => void;
}

/** Ask the vault page to filter, or to open a new login, without a reload (which would drop the keys). */
export const findInVault = (q: string) => window.dispatchEvent(new CustomEvent("pm:find", { detail: q }));
export const newLoginInVault = () => window.dispatchEvent(new Event("pm:new-login"));

const pagesOf = (nodes: ManifestNode[]): { label: string; route: string }[] =>
  nodes.flatMap((n) => [...(n.route && (n.type === "MENU" || n.type === "SUBMENU") ? [{ label: n.label, route: n.route }] : []), ...pagesOf(n.children)]);

/**
 * One box to reach anything: items in the open vault, pages, and common actions. Ctrl+K (or Cmd+K) opens it from
 * anywhere; arrows move, Enter runs, Escape closes. Items are searched in this browser, after decryption.
 */
export function CommandPalette() {
  const router = useRouter();
  const path = usePathname();
  const { activeVault, vaults, setActiveVault, lock, logout } = useSession();
  const { nodes, can } = useManifest();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const [data, setData] = useState<VaultData | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const before = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pm:palette", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pm:palette", onOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    before.current = document.activeElement as HTMLElement | null;
    setQ("");
    setAt(0);
    setTimeout(() => input.current?.focus(), 0);
    if (activeVault) loadVaultData(activeVault).then(setData, () => setData(null));
    return () => before.current?.focus?.();
  }, [open, activeVault]);

  const go = (route: string, then?: () => void) => {
    setOpen(false);
    if (path !== route) router.push(route);
    if (then) setTimeout(then, path === route ? 0 : 350);
  };

  const entries = useMemo<Entry[]>(() => {
    const term = q.trim().toLowerCase();
    const match = (s: string) => !term || s.toLowerCase().includes(term);
    const items: Entry[] = term
      ? [...(data?.items.values() ?? [])]
          .filter((r) => match(`${r.data.title} ${subtitleOf(r, r.templateId ? (data?.templates.get(r.templateId)?.def ?? null) : null)} ${(r.data.tags ?? []).join(" ")}`))
          .slice(0, 8)
          .map((r) => ({ id: `i:${r.id}`, group: "Items", label: r.data.title, hint: subtitleOf(r, r.templateId ? (data?.templates.get(r.templateId)?.def ?? null) : null), icon: FileKey2, run: () => go("/vault", () => findInVault(r.data.title)) }))
      : [];
    const switchTo: Entry[] = vaults
      .filter((v) => v.id !== activeVault?.id && match(`${v.meta.name} vault`))
      .slice(0, 6)
      .map((v) => ({
        id: `v:${v.id}`,
        group: "Vaults",
        label: `Switch to ${v.meta.name}`,
        hint: v.owner === false ? (v.ownerEmail ?? "Shared with you") : undefined,
        icon: VaultIcon,
        run: () => {
          setActiveVault(v.id);
          go("/vault");
        },
      }));
    const pages: Entry[] = pagesOf(nodes)
      .filter((p) => match(p.label))
      .map((p) => ({ id: `p:${p.route}`, group: "Go to", label: p.label, hint: p.route, icon: CornerDownLeft, run: () => go(p.route) }));
    const actions: Entry[] = [
      ...(can("vault.items.action.create") ? [{ id: "a:new", group: "Do" as const, label: "New login", icon: Plus, run: () => go("/vault", newLoginInVault) }] : []),
      ...(can("vaults.action.create") ? [{ id: "a:vault", group: "Do" as const, label: "New vault", icon: VaultIcon, run: () => (setOpen(false), window.dispatchEvent(new Event("pm:new-vault"))) }] : []),
      { id: "a:tpl", group: "Do", label: "Manage templates", icon: LayoutTemplate, run: () => go("/templates") },
      { id: "a:gen", group: "Do", label: "Generate a password", icon: Dices, run: () => go("/generator") },
      ...(can("account.action.passkeys") ? [{ id: "a:passkey", group: "Do" as const, label: "Register a passkey", icon: Fingerprint, run: () => go("/account") }] : []),
      { id: "a:lock", group: "Do", label: "Lock the vault now", icon: Lock, run: () => (setOpen(false), lock()) },
      { id: "a:out", group: "Do", label: "Sign out", icon: LogOut, run: () => (setOpen(false), void logout()) },
    ].filter((a) => match(a.label)) as Entry[];
    return [...items, ...switchTo, ...pages, ...actions];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, data, nodes, can, path, vaults, activeVault]);

  if (!open) return null;
  const pick = (e: Entry | undefined) => e?.run();

  return (
    <div className="fixed inset-0 z-[55] flex items-start justify-center px-4 pt-[12vh]">
      <div className="absolute inset-0 bg-ink/30" onClick={() => setOpen(false)} aria-hidden />
      <div role="dialog" aria-modal="true" aria-label="Find anything" className="relative w-full max-w-xl animate-pop-in overflow-hidden rounded-2xl bg-panel ring-1 ring-line/80 shadow-lift">
        <div className="flex items-center gap-3 border-b border-line px-4">
          <Search className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          <input
            ref={input}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-results"
            aria-activedescendant={entries[at] ? `palette-${entries[at]!.id}` : undefined}
            aria-label="Search items, pages and actions"
            placeholder="Search items, pages and actions"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setAt(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") setAt((i) => Math.min(entries.length - 1, i + 1));
              else if (e.key === "ArrowUp") setAt((i) => Math.max(0, i - 1));
              else if (e.key === "Enter") pick(entries[at]);
              else if (e.key === "Escape") setOpen(false);
              else return;
              e.preventDefault();
            }}
            style={{ outline: "none" }} // the dialog itself shows where focus is
            className="h-12 w-full bg-transparent text-[15px] placeholder:text-muted"
          />
          <kbd className="rounded border border-line px-1.5 py-0.5 font-mono text-[11px] text-muted">Esc</kbd>
        </div>
        <ul id="palette-results" role="listbox" aria-label="Results" className="max-h-[50vh] overflow-auto p-1.5">
          {entries.length === 0 && <li className="px-3 py-6 text-center text-sm text-muted">Nothing found. Try another word.</li>}
          {entries.map((e, i) => (
            <li key={e.id}>
              {(i === 0 || entries[i - 1]!.group !== e.group) && <p className="px-3 pb-1 pt-2 text-xs font-semibold text-muted">{e.group}</p>}
              <button
                id={`palette-${e.id}`}
                type="button"
                role="option"
                aria-selected={i === at}
                onMouseMove={() => setAt(i)}
                onClick={() => pick(e)}
                className={clsx("flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm", i === at ? "bg-brand-soft text-ink" : "text-ink")}
              >
                <e.icon className={clsx("h-4 w-4 shrink-0", i === at ? "text-brand" : "text-muted")} aria-hidden />
                <span className="min-w-0 flex-1 truncate">{e.label}</span>
                {e.hint && <span className="truncate text-xs text-muted">{e.hint}</span>}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
