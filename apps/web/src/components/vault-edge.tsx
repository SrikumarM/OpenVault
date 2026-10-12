import { VAULT_COLORS, type OpenedVault, type VaultColor } from "@pm/crypto";
import { clsx } from "clsx";

export const COLOR_NAMES: Record<VaultColor, string> = { slate: "Slate", teal: "Teal", moss: "Moss", ochre: "Ochre", plum: "Plum", rust: "Rust" };

/** A vault's tint: the one it was given, else one picked from its id so vaults still look different. */
export function vaultColor(v: Pick<OpenedVault, "id" | "meta">): VaultColor {
  if (v.meta.color && VAULT_COLORS.includes(v.meta.color)) return v.meta.color;
  let h = 0;
  for (const ch of v.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return VAULT_COLORS[h % VAULT_COLORS.length]!;
}

export const tint = (c: VaultColor) => `rgb(var(--tint-${c}))`;

/**
 * The vault edge: a short vertical bar in the vault's tint, the "where am I" signal (like the spine of a binder). It
 * marks identity only, never state, and always sits next to the vault's name.
 */
export function VaultEdge({ vault, className }: { vault: Pick<OpenedVault, "id" | "meta">; className?: string }) {
  return <span aria-hidden className={clsx("block w-1 shrink-0 rounded-full", className ?? "h-4")} style={{ background: tint(vaultColor(vault)) }} />;
}
