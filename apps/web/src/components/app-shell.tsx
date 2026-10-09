"use client";

import { clsx } from "clsx";
import {
  ArrowLeftRight,
  BadgeCheck,
  ChevronDown,
  Circle,
  Dices,
  History,
  Inbox,
  LayoutDashboard,
  Library,
  Lock,
  LogOut,
  Menu,
  Search,
  Send,
  Settings,
  Share2,
  ShieldCheck,
  Timer,
  UsersRound,
  Vault,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { api } from "@/lib/api";
import { useManifest, type ManifestNode } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { BrandMark } from "./auth-layout";
import { CommandPalette } from "./command-palette";
import { LockStrip } from "./lock-strip";
import { NotificationBell } from "./notifications";
import { VaultNav } from "./vault-nav";
import { Avatar, Button } from "./ui";

/** The server names icons; anything this app does not know falls back to a dot. */
const ICONS: Record<string, LucideIcon> = { LayoutDashboard, Vault, Library, ArrowLeftRight, History, UsersRound, Settings, ShieldCheck, BadgeCheck, Wrench, Dices, Share2, Inbox, Send };

/** Only pages and headings are links; tabs and actions are for the page itself. */
const isNav = (n: ManifestNode) => n.type === "MENU" || n.type === "SUBMENU";
const routesIn = (n: ManifestNode): string[] => [...(n.route ? [n.route] : []), ...n.children.flatMap(routesIn)];

/** Who you are in the organization, for the sidebar footer. */
function useRoleLine(): string {
  const [line, setLine] = useState("");
  useEffect(() => {
    api<{ organization: { owner: boolean; roles: string[] } | null }>("GET", "/auth/me")
      .then((me) => setLine(me.organization ? (me.organization.owner ? "Owner" : me.organization.roles.join(", ")) : ""))
      .catch(() => undefined);
  }, []);
  return line;
}

/**
 * Frame for every signed-in page: a quiet rail on the left (a drawer on small screens), the lock strip across the
 * top, and a slim bar with the finder (Ctrl+K) and notifications.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const { email, lock, logout, autoLock } = useSession();
  const { loaded, nodes, routes } = useManifest();
  const roleLine = useRoleLine();
  const [open, setOpen] = useState(false);
  const [closed, setClosed] = useState<Record<string, boolean>>({});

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
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-brand focus:px-3 focus:py-2 focus:text-on-brand">
        Skip to main content
      </a>
      {open && <div className="fixed inset-0 z-30 bg-ink/40 lg:hidden" onClick={() => setOpen(false)} aria-hidden />}

      <aside
        id="sidebar"
        className={clsx(
          "fixed inset-y-0 left-0 z-40 flex w-[248px] flex-col border-r border-line bg-panel transition-transform duration-200 lg:translate-x-0",
          open ? "translate-x-0 shadow-lift" : "-translate-x-full",
        )}
      >
        <div className="flex h-14 shrink-0 items-center justify-between px-4">
          <Link href={routes[0] ?? "/vault"} className="flex items-center gap-2.5 rounded-md">
            <BrandMark className="h-7 w-7" />
            <span className="text-[15px] font-bold tracking-tight">Open Vault</span>
          </Link>
          <button type="button" aria-label="Close menu" onClick={() => setOpen(false)} className="grid h-8 w-8 place-items-center rounded-md text-muted hover:bg-raised lg:hidden">
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        <div className="pt-1">
          <VaultNav />
        </div>

        <nav aria-label="Main" aria-busy={!loaded} className="flex-1 space-y-px overflow-auto border-t border-line px-2 py-3">
          {!loaded && [0, 1, 2, 3].map((i) => <div key={i} className="mx-1 my-1 h-8 animate-pulse rounded-md bg-line/60" aria-hidden />)}
          {nodes.filter(isNav).map((n) => {
            if (n.route) return <NavLink key={n.key} node={n} active={path === n.route} />;
            const Icon = (n.icon && ICONS[n.icon]) || Circle;
            const hasActive = routesIn(n).includes(path ?? "");
            const isOpen = !closed[n.key];
            return (
              <div key={n.key} className="pt-2">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setClosed((c) => ({ ...c, [n.key]: !c[n.key] }))}
                  className={clsx("flex w-full items-center gap-2.5 rounded-md px-3 py-1.5 text-[13px] font-semibold transition hover:bg-raised", hasActive ? "text-ink" : "text-muted")}
                >
                  <Icon className="h-4 w-4" aria-hidden />
                  <span className="flex-1 text-left">{n.label}</span>
                  <ChevronDown className={clsx("h-3.5 w-3.5 transition", !isOpen && "-rotate-90")} aria-hidden />
                </button>
                {isOpen && (
                  <div className="space-y-px pl-4">
                    {n.children.filter(isNav).map((c) => (
                      <NavLink key={c.key} node={c} active={path === c.route} sub />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        <div className="border-t border-line p-3">
          <div className="flex items-center gap-2.5 px-1 pb-2.5">
            <Avatar name={email ?? "?"} size="sm" />
            <div className="min-w-0">
              <p className="truncate text-[13px] font-semibold" title={email ?? undefined}>
                {email}
              </p>
              <p className="truncate text-xs text-muted">{roleLine || "Signed in"}</p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <button type="button" onClick={lock} title="Lock the vault now" className="inline-flex items-center justify-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-xs font-semibold transition hover:border-brand/50 hover:text-brand">
              <Lock className="h-3.5 w-3.5" aria-hidden /> Lock
            </button>
            <button type="button" onClick={logout} title="Sign out" className="inline-flex items-center justify-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-xs font-semibold transition hover:border-danger/50 hover:text-danger">
              <LogOut className="h-3.5 w-3.5" aria-hidden /> Sign out
            </button>
          </div>
        </div>
      </aside>

      <div className="sticky top-0 z-20 border-b border-line bg-bg/90 backdrop-blur">
        <LockStrip />
        <header className="flex h-14 items-center gap-3 px-4 lg:px-6">
          <button
            type="button"
            aria-label="Open menu"
            aria-controls="sidebar"
            aria-expanded={open}
            onClick={() => setOpen(true)}
            className="grid h-9 w-9 place-items-center rounded-md border border-line bg-panel text-muted hover:text-ink lg:hidden"
          >
            <Menu className="h-4 w-4" aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Find anything"
            aria-keyshortcuts="Control+K"
            onClick={() => window.dispatchEvent(new Event("pm:palette"))}
            className="flex h-9 max-w-md flex-1 items-center gap-2.5 rounded-md border border-line bg-panel px-3 text-sm text-muted transition hover:border-brand/40"
          >
            <Search className="h-4 w-4" aria-hidden />
            <span className="flex-1 text-left">Find items, pages and actions</span>
            <kbd className="hidden rounded border border-line px-1.5 py-0.5 font-mono text-[11px] sm:inline">Ctrl K</kbd>
          </button>
          <div className="ml-auto flex items-center gap-2">
            <NotificationBell />
          </div>
        </header>
      </div>

      <main id="main-content" tabIndex={-1} className="mx-auto max-w-[1400px] space-y-5 p-4 focus:outline-none sm:p-5 lg:p-6">
        {children}
      </main>

      <CommandPalette />

      {autoLock.warning !== null && (
        <div role="alertdialog" aria-label="Auto-lock warning" className="fixed bottom-5 right-5 z-50 flex max-w-sm animate-pop-in items-center gap-3 rounded-lg border border-[rgb(var(--brass))] bg-panel p-4 shadow-lift">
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

function NavLink({ node, active, sub = false }: { node: ManifestNode; active: boolean; sub?: boolean }) {
  const Icon = (node.icon && ICONS[node.icon]) || Circle;
  return (
    <Link
      href={node.route!}
      aria-current={active ? "page" : undefined}
      className={clsx(
        "relative flex items-center gap-2.5 rounded-md px-3 transition",
        sub ? "py-1.5 text-[13px]" : "py-2 text-[13.5px]",
        active ? "bg-brand-soft font-semibold text-ink" : "text-muted hover:bg-raised hover:text-ink",
      )}
    >
      {active && <span className="absolute inset-y-1.5 left-0 w-[3px] rounded-r bg-brand" aria-hidden />}
      <Icon className={clsx("h-4 w-4 shrink-0", active ? "text-brand" : "")} aria-hidden />
      {node.label}
    </Link>
  );
}
