"use client";

import { clsx } from "clsx";
import { ArrowLeftRight, BadgeCheck, ChevronDown, Circle, History, LayoutDashboard, Lock, LogOut, Menu, Search, Settings, ShieldCheck, Timer, UsersRound, Vault, X, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { useManifest, type ManifestNode } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { BrandMark } from "./auth-layout";
import { NotificationBell } from "./notifications";
import { VaultSwitcher } from "./vault-switcher";
import { Avatar, Button } from "./ui";

/** The server names icons; anything this app does not know falls back to a dot. */
const ICONS: Record<string, LucideIcon> = { LayoutDashboard, Vault, ArrowLeftRight, History, UsersRound, Settings, ShieldCheck, BadgeCheck };

/** Only pages and headings are links; tabs and actions are for the page itself. */
const isNav = (n: ManifestNode) => n.type === "MENU" || n.type === "SUBMENU";

/** Frame for every signed-in page: a sidebar on large screens, a slide-over drawer on small ones. */
export function AppShell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const { email, lock, logout, autoLock } = useSession();
  const { loaded, nodes, routes } = useManifest();
  const [open, setOpen] = useState(false);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const [term, setTerm] = useState("");

  useEffect(() => setOpen(false), [path]);
  // A page that is not in your menu is not for you: go to the first one that is.
  useEffect(() => {
    if (loaded && path && routes.length > 0 && !routes.includes(path)) router.replace(routes[0]!);
  }, [loaded, routes, path, router]);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [open]);

  return (
    <div className="min-h-screen lg:pl-[248px]">
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-lg focus:bg-brand focus:px-3 focus:py-2 focus:text-white">
        Skip to main content
      </a>
      {open && <div className="fixed inset-0 z-30 animate-fade-in bg-ink/40 backdrop-blur-sm lg:hidden" onClick={() => setOpen(false)} aria-hidden />}

      <aside
        id="sidebar"
        className={clsx(
          "fixed inset-y-0 left-0 z-40 flex w-[248px] flex-col border-r border-line bg-panel/95 backdrop-blur transition-transform duration-200 lg:translate-x-0",
          open ? "translate-x-0 shadow-lift" : "-translate-x-full",
        )}
      >
        <div className="flex h-[60px] items-center justify-between border-b border-line px-5">
          <div className="flex items-center gap-2.5">
            <BrandMark className="h-9 w-9" />
            <span className="font-semibold tracking-tight">Open Vault</span>
          </div>
          <button type="button" aria-label="Close menu" onClick={() => setOpen(false)} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-brand-soft lg:hidden">
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        <VaultSwitcher />

        <nav aria-label="Main" aria-busy={!loaded} className="flex-1 space-y-0.5 overflow-auto px-3 py-2">
          {!loaded && [0, 1, 2, 3].map((i) => <div key={i} className="h-10 animate-pulse rounded-xl bg-line/60" aria-hidden />)}
          {nodes.filter(isNav).map((n) =>
            n.route ? (
              <NavLink key={n.key} node={n} active={path === n.route} />
            ) : (
              <div key={n.key} className="pt-3">
                <button
                  type="button"
                  aria-expanded={!closed[n.key]}
                  onClick={() => setClosed((c) => ({ ...c, [n.key]: !c[n.key] }))}
                  className="flex w-full items-center justify-between rounded-lg px-3 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wider text-muted hover:text-ink"
                >
                  {n.label}
                  <ChevronDown className={clsx("h-3.5 w-3.5 transition", closed[n.key] && "-rotate-90")} aria-hidden />
                </button>
                {!closed[n.key] && (
                  <div className="space-y-0.5">
                    {n.children.filter(isNav).map((c) => (
                      <NavLink key={c.key} node={c} active={path === c.route} />
                    ))}
                  </div>
                )}
              </div>
            ),
          )}
        </nav>

        <div className="space-y-3 border-t border-line p-3">
          <div className="flex items-center gap-2.5 rounded-xl bg-raised px-3 py-2.5">
            <Avatar name={email ?? "?"} size="sm" />
            <div className="min-w-0">
              <p className="truncate text-sm font-medium" title={email ?? undefined}>
                {email}
              </p>
              <p className="flex items-center gap-1 text-xs text-ok">
                <ShieldCheck className="h-3 w-3" aria-hidden /> End-to-end encrypted
              </p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={lock}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-line bg-panel px-3 py-2 text-sm font-medium shadow-sm transition hover:border-warn/50 hover:bg-warn-soft hover:text-warn"
            >
              <Lock className="h-4 w-4" aria-hidden /> Lock
            </button>
            <button
              type="button"
              onClick={logout}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-line bg-panel px-3 py-2 text-sm font-medium shadow-sm transition hover:border-danger/50 hover:bg-danger-soft hover:text-danger"
            >
              <LogOut className="h-4 w-4" aria-hidden /> Sign out
            </button>
          </div>
        </div>
      </aside>

      <header className="sticky top-0 z-20 flex h-[60px] items-center gap-3 border-b border-line bg-panel/80 px-4 shadow-[0_1px_0_rgb(var(--line)/0.4)] backdrop-blur lg:px-6">
        <button
          type="button"
          aria-label="Open menu"
          aria-controls="sidebar"
          aria-expanded={open}
          onClick={() => setOpen(true)}
          className="grid h-9 w-9 place-items-center rounded-lg border border-line bg-panel text-muted shadow-sm hover:bg-brand-soft hover:text-brand lg:hidden"
        >
          <Menu className="h-4 w-4" aria-hidden />
        </button>
        <form
          role="search"
          className="relative hidden max-w-sm flex-1 sm:block"
          onSubmit={(e) => {
            e.preventDefault();
            const q = term.trim();
            if (q) router.push(`/vault?q=${encodeURIComponent(q)}`);
          }}
        >
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden />
          <input
            aria-label="Find an item"
            placeholder="Search items…"
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            className="w-full rounded-lg border border-line bg-raised py-1.5 pl-9 pr-3 text-sm placeholder:text-muted/70 focus:border-brand focus:bg-panel focus:outline-none focus:ring-4 focus:ring-brand/15"
          />
        </form>
        <p className="hidden items-center gap-2 text-sm text-muted xl:flex">
          <span className="h-2 w-2 rounded-full bg-ok shadow-[0_0_0_4px_rgb(var(--ok)/0.18)]" aria-hidden /> Vault unlocked on this device
        </p>
        <div className="ml-auto flex items-center gap-2">
          <NotificationBell />
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="mx-auto max-w-6xl space-y-5 p-4 focus:outline-none sm:p-5 lg:p-6">{children}</main>

      {autoLock.warning !== null && (
        <div role="alertdialog" aria-label="Auto-lock warning" className="fixed bottom-5 right-5 z-50 flex max-w-sm animate-pop-in items-center gap-3 rounded-2xl border border-warn/40 bg-panel p-4 shadow-lift">
          <Timer className="h-5 w-5 shrink-0 text-warn" aria-hidden />
          <p className="text-sm">
            Locking in <strong>{autoLock.warning} s</strong> because there has been no activity.
          </p>
          <Button size="sm" onClick={autoLock.stay}>
            Stay unlocked
          </Button>
        </div>
      )}
    </div>
  );
}

function NavLink({ node, active }: { node: ManifestNode; active: boolean }) {
  const Icon = (node.icon && ICONS[node.icon]) || Circle;
  return (
    <Link
      href={node.route!}
      aria-current={active ? "page" : undefined}
      className={clsx(
        "group flex items-center gap-3 rounded-lg px-3 py-2 text-[13.5px] font-medium transition",
        active ? "bg-brand-gradient text-white shadow-glow" : "text-muted hover:bg-brand-soft hover:text-brand",
      )}
    >
      <Icon className={clsx("h-4 w-4 transition group-hover:scale-110", active && "text-white")} aria-hidden />
      {node.label}
    </Link>
  );
}
