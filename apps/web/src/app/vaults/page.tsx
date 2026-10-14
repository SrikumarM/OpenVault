"use client";

import { EntityIcon } from "@/components/entity-icon";
import { parseIconRef } from "@/lib/icons";
import type { OpenedVault } from "@pm/crypto";
import { ArrowUpRight, Pencil, Plus, Share2, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { useCanCreateVault } from "@/components/vault-nav";
import { MenuButton } from "@/components/menu-button";
import { Modal } from "@/components/modal";
import { Badge, Button, PageHeader } from "@/components/ui";
import { DeleteVaultDialog, VaultDetailsDialog } from "@/components/vault-dialogs";
import { tint, vaultColor } from "@/components/vault-edge";
import { useSession } from "@/lib/session";
import { SharePanel } from "../vault/share";
import { formatWith } from "@/lib/format";

const dateFmt = { format: (d: Date) => formatWith(d, { year: "numeric", month: "short", day: "numeric" }) };

/** Every vault you can open, as a table like Users: yours first, then those shared with you; a row opens it. */
export default function VaultsPage() {
  const router = useRouter();
  const canCreate = useCanCreateVault();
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
          canCreate && (
            <Button icon={Plus} onClick={() => window.dispatchEvent(new Event("pm:new-vault"))}>
              New vault
            </Button>
          )
        }
      />

      <section className="surface overflow-hidden">
        <div className="overflow-x-auto">
          <table aria-label="Your vaults and the vaults shared with you" className="w-full min-w-[46rem] text-left text-sm">
            <thead className="text-xs text-muted">
              <tr className="border-b border-line bg-raised/60">
                <th scope="col" className="px-5 py-3 font-semibold">
                  Vault
                </th>
                <th scope="col" className="px-3 py-3 font-semibold">
                  Access
                </th>
                <th scope="col" className="px-3 py-3 text-right font-semibold">
                  Items
                </th>
                <th scope="col" className="px-3 py-3 text-right font-semibold">
                  People
                </th>
                <th scope="col" className="px-3 py-3 font-semibold">
                  Created
                </th>
                <th scope="col" className="px-5 py-3">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {vaults.map((v) => {
                const mine = v.owner !== false;
                const c = tint(vaultColor(v));
                const people = v.members ?? 1;
                return (
                  <tr key={v.id} aria-label={v.meta.name} className="cursor-pointer transition hover:bg-raised/60" onClick={() => open(v)}>
                    <td className="px-5 py-3">
                      <span className="flex min-w-0 items-center gap-3">
                        {parseIconRef(v.meta.icon) ? (
                          <EntityIcon icon={v.meta.icon} name={v.meta.name} tint={vaultColor(v)} />
                        ) : (
                          <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-xl text-sm font-extrabold text-white" style={{ background: c }}>
                            {(v.meta.name.trim()[0] ?? "?").toUpperCase()}
                          </span>
                        )}
                        <span className="min-w-0">
                          <span className="block truncate font-semibold">{v.meta.name}</span>
                          <span className="block max-w-[28rem] truncate text-xs text-muted">{v.meta.description || (mine ? "No description" : "Shared with you as a whole vault")}</span>
                        </span>
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      {mine ? (
                        <span className="flex flex-col items-start gap-0.5">
                          <Badge tone="brand">Owner</Badge>
                          <span className="text-xs text-muted">{people <= 1 ? "Only you" : `You and ${people - 1} ${people === 2 ? "other" : "others"}`}</span>
                        </span>
                      ) : (
                        <span className="flex flex-col items-start gap-0.5">
                          <Badge tone="info">Shared with you</Badge>
                          <span className="max-w-[14rem] truncate text-xs text-muted">by {v.ownerEmail ?? "someone else"}</span>
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">{v.items ?? "–"}</td>
                    <td className="px-3 py-3 text-right tabular-nums">{people}</td>
                    <td className="whitespace-nowrap px-3 py-3 text-muted">{v.createdAt ? dateFmt.format(new Date(v.createdAt)) : "–"}</td>
                    <td className="px-5 py-3" onClick={(e) => e.stopPropagation()}>
                      <span className="flex items-center justify-end gap-1.5">
                        <Button size="sm" variant="ghost" icon={ArrowUpRight} onClick={() => open(v)} aria-label={`Open ${v.meta.name}`}>
                          Open
                        </Button>
                        <MenuButton
                          label={`Actions for ${v.meta.name}`}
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
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {canCreate && (
        <button
          type="button"
          onClick={() => window.dispatchEvent(new Event("pm:new-vault"))}
          className="flex w-full items-center gap-3 border-t border-line px-5 py-3 text-left text-sm font-semibold text-muted transition hover:bg-brand-soft/40 hover:text-brand"
        >
          <span className="grid h-9 w-9 place-items-center rounded-xl border border-dashed border-line">
            <Plus className="h-4 w-4" aria-hidden />
          </span>
          <span>
            Create a vault
            <span className="block text-xs font-normal">Keep work, family or a project apart, each with its own key.</span>
          </span>
        </button>
        )}
      </section>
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
