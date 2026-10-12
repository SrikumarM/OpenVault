"use client";

import { EntityIcon } from "@/components/entity-icon";
import { parseIconRef } from "@/lib/icons";
import type { OpenedVault } from "@pm/crypto";
import { ArrowUpRight, Pencil, Plus, Share2, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { MenuButton } from "@/components/menu-button";
import { Modal } from "@/components/modal";
import { Badge, Button, PageHeader } from "@/components/ui";
import { DeleteVaultDialog, VaultDetailsDialog } from "@/components/vault-dialogs";
import { tint, vaultColor } from "@/components/vault-edge";
import { useSession } from "@/lib/session";
import { SharePanel } from "../vault/share";

const dateFmt = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });

/** Every vault you can open, as cards: yours first, then those shared with you, and a card to make a new one. */
export default function VaultsPage() {
  const router = useRouter();
  const { status, vaults, setActiveVault } = useSession();
  const [editing, setEditing] = useState<OpenedVault | null>(null);
  const [deleting, setDeleting] = useState<OpenedVault | null>(null);
  const [sharing, setSharing] = useState<OpenedVault | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);
  if (status !== "unlocked") return null;

  const open = (v: OpenedVault) => {
    setActiveVault(v.id);
    router.push("/vault");
  };
  const owned = vaults.filter((v) => v.owner !== false).length;

  return (
    <AppShell>
      <PageHeader
        title="Vaults"
        subtitle="Each vault has its own key. Share a whole vault with the people who need everything in it, or share single folders and items from inside."
        actions={
          <Button icon={Plus} onClick={() => window.dispatchEvent(new Event("pm:new-vault"))}>
            New vault
          </Button>
        }
      />

      <ul aria-label="Your vaults and the vaults shared with you" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {vaults.map((v) => {
          const mine = v.owner !== false;
          const c = tint(vaultColor(v));
          const people = v.members ?? 1;
          return (
            <li key={v.id} aria-label={v.meta.name} className="surface group relative flex flex-col overflow-hidden p-5 transition hover:shadow-lift">
              {/* the vault's tint as a soft wash in the corner: identity, like the cards in the rail */}
              <span aria-hidden className="pointer-events-none absolute -right-10 -top-10 h-32 w-32 rounded-full opacity-[0.12] blur-2xl" style={{ background: c }} />
              <div className="flex items-start gap-3.5">
                {parseIconRef(v.meta.icon) ? (
                  <EntityIcon icon={v.meta.icon} name={v.meta.name} size="lg" tint={vaultColor(v)} />
                ) : (
                  <span aria-hidden className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl text-lg font-extrabold text-white shadow-card" style={{ background: c }}>
                    {(v.meta.name.trim()[0] ?? "?").toUpperCase()}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <button type="button" onClick={() => open(v)} className="block max-w-full truncate text-left text-[17px] font-bold hover:text-brand">
                    {v.meta.name}
                  </button>
                  <p className="truncate text-[13px] text-muted">{mine ? (people <= 1 ? "Only you" : `You and ${people - 1} ${people === 2 ? "other" : "others"}`) : `Shared by ${v.ownerEmail ?? "someone else"}`}</p>
                </div>
                <MenuButton
                  label={`Actions for ${v.meta.name}`}
                  className="relative"
                  items={[
                    { label: "Open", icon: ArrowUpRight, onSelect: () => open(v) },
                    ...(mine
                      ? [
                          { label: "Edit name, colour and icon", icon: Pencil, onSelect: () => setEditing(v) },
                          { label: "Share vault", icon: Share2, onSelect: () => setSharing(v) },
                          { label: owned <= 1 ? "Delete vault (keep at least one)" : "Delete vault", icon: Trash2, danger: true, disabled: owned <= 1, onSelect: () => setDeleting(v) },
                        ]
                      : []),
                  ]}
                />
              </div>
              <p className="mt-4 line-clamp-2 min-h-[2.5rem] text-sm text-muted">{v.meta.description || (mine ? "No description yet." : "Shared with you as a whole vault.")}</p>
              <dl className="mt-4 grid grid-cols-3 gap-2 rounded-xl bg-raised p-3 text-center">
                <div>
                  <dt className="text-[11.5px] font-semibold text-muted">Items</dt>
                  <dd className="text-lg font-extrabold tabular-nums">{v.items ?? "–"}</dd>
                </div>
                <div>
                  <dt className="text-[11.5px] font-semibold text-muted">People</dt>
                  <dd className="text-lg font-extrabold tabular-nums">{people}</dd>
                </div>
                <div>
                  <dt className="text-[11.5px] font-semibold text-muted">Created</dt>
                  <dd className="truncate pt-1 text-[13px] font-semibold">{v.createdAt ? dateFmt.format(new Date(v.createdAt)) : "–"}</dd>
                </div>
              </dl>
              <div className="mt-4 flex items-center justify-between gap-2">
                {mine ? <Badge tone="brand">Owner</Badge> : <Badge tone="info">Shared with you</Badge>}
                <Button size="sm" variant="ghost" icon={ArrowUpRight} onClick={() => open(v)} aria-label={`Open ${v.meta.name}`}>
                  Open
                </Button>
              </div>
            </li>
          );
        })}
        <li>
          <button
            type="button"
            onClick={() => window.dispatchEvent(new Event("pm:new-vault"))}
            className="flex h-full min-h-[15rem] w-full flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-line text-muted transition hover:border-brand/50 hover:bg-brand-soft/40 hover:text-brand"
          >
            <span className="grid h-12 w-12 place-items-center rounded-2xl bg-panel shadow-card ring-1 ring-line/70">
              <Plus className="h-5 w-5" aria-hidden />
            </span>
            <span className="text-sm font-semibold">Create a vault</span>
            <span className="max-w-[16rem] text-center text-xs">Keep work, family or a project apart, each with its own key.</span>
          </button>
        </li>
      </ul>
      <p className="text-xs text-muted">Template libraries are not listed here: find them under Templates.</p>

      {editing && <VaultDetailsDialog vault={editing} onClose={() => setEditing(null)} />}
      {deleting && <DeleteVaultDialog vault={deleting} onClose={() => setDeleting(null)} />}
      {sharing && (
        <Modal title={`Share "${sharing.meta.name}"`} description="People you add get their own copy of the vault key, sealed to their account." size="lg" onClose={() => setSharing(null)}>
          <SharePanel vault={sharing} bare />
        </Modal>
      )}
    </AppShell>
  );
}
