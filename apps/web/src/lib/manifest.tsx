"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "./api";
import { useSession } from "./session";

export interface ManifestNode {
  key: string;
  type: "MENU" | "SUBMENU" | "TAB" | "ACTION";
  label: string;
  route: string | null;
  icon: string | null;
  access: "VIEW" | "MANAGE";
  children: ManifestNode[];
}

interface Manifest {
  permVersion: number;
  nodes: ManifestNode[];
  allowed: string[];
}

interface Ctx {
  loaded: boolean;
  nodes: ManifestNode[];
  /** Pages the person may open, in menu order. */
  routes: string[];
  refresh(): Promise<void>;
  /** May the person use this menu, tab or action? Always false until the menu has loaded for the vault in use. */
  can(key: string): boolean;
}

const ManifestCtx = createContext<Ctx | null>(null);

export function useManifest(): Ctx {
  const c = useContext(ManifestCtx);
  if (!c) throw new Error("ManifestProvider missing");
  return c;
}
/** `useCan("vault.items.action.delete")`. The server decides what is allowed; this only decides what the screen shows. */
export const useCan = (key: string): boolean => useManifest().can(key);

const routesOf = (nodes: ManifestNode[]): string[] => nodes.flatMap((n) => [...(n.route ? [n.route] : []), ...routesOf(n.children)]);

/**
 * The navigation and the buttons come from the server, which builds them from the person's roles, grants and the vault
 * they are working in. The menu is asked for again when the vault changes, every minute, and when the tab is focused,
 * so a role change shows up without signing in again.
 */
export function ManifestProvider({ children }: { children: ReactNode }) {
  const { status, activeVault } = useSession();
  const vaultId = activeVault?.id;
  const [state, setState] = useState<{ manifest: Manifest; forVault: string | undefined } | null>(null);

  const refresh = useCallback(async () => {
    if (status !== "unlocked") return;
    try {
      const m = await api<Manifest>("GET", `/me/manifest${vaultId ? `?vaultId=${vaultId}` : ""}`);
      setState({ manifest: m, forVault: vaultId });
    } catch {
      /* keep the last menu; the next try may work */
    }
  }, [status, vaultId]);

  useEffect(() => {
    if (status !== "unlocked") {
      setState(null);
      return;
    }
    void refresh();
    const t = setInterval(() => void refresh(), 60_000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(t);
      window.removeEventListener("focus", onFocus);
    };
  }, [status, refresh]);

  const value = useMemo<Ctx>(() => {
    const allowed = new Set(state?.manifest.allowed ?? []);
    const nodes = state?.manifest.nodes ?? [];
    return {
      loaded: state !== null,
      nodes,
      routes: routesOf(nodes),
      refresh,
      // Vault-level answers belong to one vault: never show them for another.
      can: (key) => allowed.has(key) && (!key.startsWith("vault.") || state?.forVault === vaultId),
    };
  }, [state, vaultId, refresh]);

  return <ManifestCtx.Provider value={value}>{children}</ManifestCtx.Provider>;
}
