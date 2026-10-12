"use client";

import { clsx } from "clsx";
import {
  ArrowLeftRight,
  BadgeCheck,
  ChevronDown,
  ChevronRight,
  CircleUserRound,
  Circle,
  Dices,
  History,
  Inbox,
  LayoutDashboard,
  LayoutTemplate,
  Library,
  Lock,
  LogOut,
  Menu,
  Plus,
  Search,
  Send,
  Settings,
  Share2,
  ShieldCheck,
  Timer,
  Users,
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
import { NewVaultDialogHost } from "./vault-nav";
import { Button } from "./ui";

/** The server names icons; anything this app does not know falls back to a dot. */
const ICONS: Record<string, LucideIcon> = { CircleUserRound, LayoutDashboard, LayoutTemplate, Vault, Library, ArrowLeftRight, History, UsersRound, Settings, ShieldCheck, BadgeCheck, Wrench, Dices, Share2, Inbox, Send, Users };

/** Only pages and headings are links; tabs and actions are for the page itself. */
const isNav = (n: ManifestNode) => n.type === "MENU" || n.type === "SUBMENU";
const routesIn = (n: ManifestNode): string[] => [...(n.route ? [n.route] : []), ...n.children.flatMap(routesIn)];

/** Who you are in the organization, for the rail footer. */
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
 * Frame for every signed-in page. An ink-blue rail floats on the left (a drawer on small screens): your vaults as
 * cards at the top, then the menu, then who you are. The page sits on a light canvas under a slim bar with the finder
 * (Ctrl+K), notifications and the lock strip.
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
    <div className="canvas-texture min-h-screen lg:pl-[292px]">
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-xl focus:bg-brand focus:px-3 focus:py-2 focus:text-on-brand">
        Skip to main content
      </a>
      {open && <div className="fixed inset-0 z-30 bg-ink/50 backdrop-blur-sm lg:hidden" onClick={() => setOpen(false)} aria-hidden />}

      <aside
        id="sidebar"
        className={clsx(
          "fixed inset-y-0 left-0 z-40 flex w-[280px] flex-col bg-rail text-rail-ink shadow-rail ring-1 ring-white/[0.06] transition-transform duration-200 lg:inset-y-3 lg:left-3 lg:w-[268px] lg:translate-x-0 lg:rounded-3xl",
          open ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="flex h-16 shrink-0 items-center justify-between px-5">
          <Link href={routes[0] ?? "/vault"} className="flex items-center gap-2.5 rounded-xl">
            <BrandMark className="h-8 w-8" />
            <span className="text-[15px] font-extrabold tracking-tight">Open Vault</span>
          </Link>
          <button type="button" aria-label="Close menu" onClick={() => setOpen(false)} className="grid h-9 w-9 place-items-center rounded-xl text-rail-muted hover:bg-rail-2 hover:text-rail-ink lg:hidden">
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        <div className="px-3 pb-3">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              if (path !== "/vault") router.push("/vault");
              setTimeout(() => window.dispatchEvent(new Event("pm:new-login")), path === "/vault" ? 0 : 400);
            }}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-brand text-sm font-bold text-on-brand shadow-[inset_0_1px_0_rgb(255_255_255/0.2)] transition hover:bg-brand-2 active:scale-[0.99]"
          >
            <Plus className="h-4 w-4" aria-hidden /> New item
          </button>
        </div>

        <nav aria-label="Main" aria-busy={!loaded} className="rail-scroll flex-1 space-y-0.5 overflow-y-auto px-3 pb-3">
          {!loaded && [0, 1, 2, 3].map((i) => <div key={i} className="mx-1 my-1.5 h-9 animate-pulse rounded-xl bg-rail-2" aria-hidden />)}
          {nodes.filter(isNav).map((n) => {
            // "Vaults" leads to the vault cards; an open vault (/vault) counts as being inside it, so it is not listed itself.
            // Your account is reached from who you are, at the foot of the rail and in the top bar.
            if (n.key === "vault" || n.key === "account") return null;
            if (n.key === "vaults") return <NavLink key={n.key} node={n} active={path === "/vaults" || path === "/vault"} />;
            if (n.route) return <NavLink key={n.key} node={n} active={path === n.route} />;
            const Icon = (n.icon && ICONS[n.icon]) || Circle;
            const hasActive = routesIn(n).includes(path ?? "");
            const isOpen = !closed[n.key];
            return (
              <div key={n.key} className="pt-1">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setClosed((c) => ({ ...c, [n.key]: !c[n.key] }))}
                  className={clsx("flex w-full items-center gap-3 rounded-xl px-3 py-2 text-[13.5px] font-semibold transition hover:bg-rail-2", hasActive ? "text-rail-ink" : "text-rail-muted hover:text-rail-ink")}
                >
                  <Icon className="h-[18px] w-[18px]" aria-hidden />
                  <span className="flex-1 text-left">{n.label}</span>
                  <ChevronDown className={clsx("h-3.5 w-3.5 transition", !isOpen && "-rotate-90")} aria-hidden />
                </button>
                {isOpen && (
                  <div className="ml-[21px] space-y-0.5 border-l border-rail-line pl-2.5">
                    {n.children.filter(isNav).map((c) => (
                      <NavLink key={c.key} node={c} active={path === c.route} sub />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        <div className="m-3 mt-0 rounded-2xl bg-rail-2 p-3">
          <Link
            href="/account"
            aria-label="Your account"
            aria-current={path === "/account" ? "page" : undefined}
            className={clsx("-m-1.5 mb-1.5 flex items-center gap-2.5 rounded-xl p-1.5 transition hover:bg-rail-3", path === "/account" && "bg-rail-3")}
          >
            <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-brand text-sm font-bold text-on-brand">
              {(email ?? "?").trim()[0]?.toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13px] font-semibold" title={email ?? undefined}>
                {email}
              </p>
              <p className="truncate text-xs text-rail-muted">{roleLine || "Signed in"}</p>
            </div>
            <ChevronRight className="h-4 w-4 shrink-0 text-rail-muted" aria-hidden />
          </Link>
          <div className="grid grid-cols-2 gap-1.5">
            <button type="button" onClick={lock} title="Lock the vault now" className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-rail-3 text-xs font-semibold text-rail-ink transition hover:bg-brand hover:text-on-brand">
              <Lock className="h-3.5 w-3.5" aria-hidden /> Lock
            </button>
            <button type="button" onClick={logout} title="Sign out" className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl text-xs font-semibold text-rail-muted transition hover:bg-rail-3 hover:text-rail-ink">
              <LogOut className="h-3.5 w-3.5" aria-hidden /> Sign out
            </button>
          </div>
        </div>
      </aside>

      <div className="sticky top-0 z-20 bg-bg/80 backdrop-blur-xl">
        <LockStrip />
        <header className="flex h-16 items-center gap-3 px-4 sm:px-6 lg:px-8">
          <button
            type="button"
            aria-label="Open menu"
            aria-controls="sidebar"
            aria-expanded={open}
            onClick={() => setOpen(true)}
            className="grid h-10 w-10 place-items-center rounded-xl bg-panel text-muted shadow-card ring-1 ring-line/70 hover:text-ink lg:hidden"
          >
            <Menu className="h-4 w-4" aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Find anything"
            aria-keyshortcuts="Control+K"
            onClick={() => window.dispatchEvent(new Event("pm:palette"))}
            className="flex h-10 max-w-md flex-1 items-center gap-2.5 rounded-xl bg-panel px-3.5 text-sm text-muted shadow-card ring-1 ring-line/70 transition hover:text-ink hover:ring-brand/30"
          >
            <Search className="h-4 w-4" aria-hidden />
            <span className="flex-1 truncate text-left">Find items, pages and actions</span>
            <kbd className="hidden rounded-md bg-raised px-1.5 py-0.5 font-mono text-[11px] text-muted sm:inline">Ctrl K</kbd>
          </button>
          <div className="ml-auto flex items-center gap-2">
            <NotificationBell />
            <Link href="/account" title={email ?? undefined} aria-label="Your account" className="grid h-10 w-10 place-items-center rounded-full bg-brand text-sm font-bold text-on-brand shadow-card ring-2 ring-panel">
              {(email ?? "?").trim()[0]?.toUpperCase()}
            </Link>
          </div>
        </header>
      </div>

      <main id="main-content" tabIndex={-1} className="mx-auto max-w-[1440px] space-y-6 px-4 pb-10 pt-2 focus:outline-none sm:px-6 lg:px-8">
        {children}
      </main>

      <CommandPalette />
      <NewVaultDialogHost />

      {autoLock.warning !== null && (
        <div role="alertdialog" aria-label="Auto-lock warning" className="fixed bottom-5 right-5 z-50 flex max-w-sm animate-pop-in items-center gap-3 rounded-2xl bg-panel p-4 shadow-lift ring-1 ring-[rgb(var(--brass))]">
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
        "flex items-center gap-3 rounded-xl px-3 transition",
        sub ? "py-1.5 text-[13px]" : "py-2 text-[13.5px] font-semibold",
        active ? "bg-rail-3 text-rail-ink" : "text-rail-muted hover:bg-rail-2 hover:text-rail-ink",
      )}
    >
      <Icon className={clsx("shrink-0", sub ? "h-4 w-4" : "h-[18px] w-[18px]", active && "text-brand")} aria-hidden />
      <span className="flex-1">{node.label}</span>
      {active && <span className="h-1.5 w-1.5 rounded-full bg-brand" aria-hidden />}
    </Link>
  );
}
