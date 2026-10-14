"use client";

import type { OpenedVault } from "@pm/crypto";
import { CalendarClock, ChevronDown, Folder, KeyRound, ListFilter, Plus, Send, Settings2, Share2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { MenuButton } from "@/components/menu-button";
import { Badge, Button, EmptyState, ErrorText, PageHeader } from "@/components/ui";
import { VaultEdge } from "@/components/vault-edge";
import { api, ApiError } from "@/lib/api";
import { folderPath, loadVaultData, type VaultData } from "@/lib/items";
import { useSession } from "@/lib/session";
import { ShareDialog, type ShareTarget } from "../../vault/share-dialog";
import { NewShareDialog } from "./new-share";
import { RuleDialogs, RuleRow, useShareRules, type RuleDialog } from "./rules";
import { formatDate } from "@/lib/format";

interface Member {
  userId: string;
  email: string;
  level: "read" | "edit";
  expiresAt: string | null;
}
interface VaultShares {
  vaultId: string;
  scopes: { id: string; scopeType: "FOLDER" | "ITEM"; scopeId: string; members: Member[] }[];
  vaultMembers: Member[];
}
/** One vault's shares, with its contents decrypted to name the folders and items. */
interface Group extends VaultShares {
  vault: OpenedVault;
  data: VaultData;
}

const WEEK = 7 * 86_400_000;
const soon = (m: Member) => !!m.expiresAt && new Date(m.expiresAt).getTime() - Date.now() < WEEK;

/**
 * Everything I shared, vault by vault: first the vault's sharing rules (they share the items that match conditions,
 * and Sync shares what matches later), then the whole vault, folders and items it shares, each marked direct or by
 * which rule. Shares that end within a week are listed on top.
 */
export default function SharedByMe() {
  const router = useRouter();
  const { status, vaults, setActiveVault } = useSession();
  const [creating, setCreating] = useState(false);
  const { rules, error: rulesError, load: loadRules } = useShareRules();
  const [ruleDialog, setRuleDialog] = useState<RuleDialog>(null);
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [target, setTarget] = useState<{ group: Group; target: ShareTarget } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  const load = useCallback(async () => {
    try {
      const r = await api<{ vaults: VaultShares[] }>("GET", "/shared-by-me");
      const out: Group[] = [];
      for (const g of r.vaults) {
        const vault = vaults.find((v) => v.id === g.vaultId);
        if (vault) out.push({ ...g, vault, data: await loadVaultData(vault) });
      }
      setGroups(out);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load your shares");
    }
  }, [vaults]);
  const reload = useCallback(async () => {
    await Promise.all([load(), loadRules()]);
  }, [load, loadRules]);
  useEffect(() => {
    if (status === "unlocked") void load();
  }, [status, load]);

  if (status !== "unlocked") return null;

  // Which rule shared an item, to say so next to the share.
  const viaRule = new Map<string, string>();
  for (const r of rules ?? []) if (r.def) for (const id of r.items) viaRule.set(id, r.def.name);
  // A vault appears when it shares something or has a rule (a new rule may not have shared anything yet).
  const ids = [...new Set([...(groups ?? []).map((g) => g.vaultId), ...(rules ?? []).map((r) => r.vaultId)])];
  const sections = ids
    .map((id) => ({ id, group: groups?.find((g) => g.vaultId === id) ?? null, vault: vaults.find((v) => v.id === id), rules: (rules ?? []).filter((r) => r.vaultId === id) }))
    .filter((x) => x.vault || x.rules.length);
  const owned = vaults.filter((v) => v.owner !== false);

  const nameOf = (g: Group, s: VaultShares["scopes"][number]) =>
    s.scopeType === "FOLDER" ? folderPath(g.data.folders, s.scopeId) || "Folder" : (g.data.items.get(s.scopeId)?.data.title ?? "Item");
  const ending = (groups ?? []).flatMap((g) => [
    ...g.scopes.flatMap((s) => s.members.filter(soon).map((m) => ({ what: `${nameOf(g, s)} (${g.vault.meta.name})`, m }))),
    ...g.vaultMembers.filter(soon).map((m) => ({ what: g.vault.meta.name, m })),
  ]);
  const level = (m: Member) => <Badge tone={m.level === "edit" ? "ok" : "neutral"}>{m.level === "edit" ? "Read and edit" : "Read only"}</Badge>;
  const people = (list: Member[]) =>
    list.length === 0 ? (
      <span className="text-muted">Nobody any more</span>
    ) : (
      <ul className="space-y-1">
        {list.map((m) => (
          <li key={m.userId} className="flex flex-wrap items-center gap-2">
            {m.email} {level(m)} {m.expiresAt && <span className="text-xs text-muted">until {formatDate(m.expiresAt)}</span>}
          </li>
        ))}
      </ul>
    );

  return (
    <AppShell>
      <PageHeader
        title="Shared by me"
        subtitle="Who can open what you shared, and until when. Removing someone also replaces the key they had."
        actions={
          owned.length > 0 && (
            <MenuButton
              label="New share"
              trigger={
                <span className="inline-flex h-10 items-center gap-2 whitespace-nowrap rounded-xl bg-brand px-4 text-sm font-semibold text-on-brand shadow-card transition hover:bg-brand-2">
                  <Plus className="h-4 w-4" aria-hidden /> New share <ChevronDown className="h-4 w-4" aria-hidden />
                </span>
              }
              items={[
                { label: "Share a vault, folder or item", icon: Share2, hint: "With chosen people, now", onSelect: () => setCreating(true) },
                { label: "Share by rule", icon: ListFilter, hint: "Every item that matches, with Sync for later ones", onSelect: () => setRuleDialog({ kind: "edit", rule: null }) },
              ]}
            />
          )
        }
      />
      <ErrorText error={error ?? rulesError} />
      {creating && <NewShareDialog onClose={() => setCreating(false)} onChanged={reload} />}
      <RuleDialogs dialog={ruleDialog} setDialog={setRuleDialog} onChanged={reload} />
        <>
          {ending.length > 0 && (
            <section aria-label="Ending soon" className="rounded-lg border border-warn/40 bg-warn-soft/40 p-4">
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <CalendarClock className="h-4 w-4 text-warn" aria-hidden /> Ending within a week
              </h2>
              <ul className="space-y-1 text-sm">
                {ending.map(({ what, m }) => (
                  <li key={what + m.userId}>
                    <strong>{m.email}</strong> loses access to <strong>{what}</strong> on {formatDate(m.expiresAt!)}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {groups === null || rules === null ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : sections.length === 0 ? (
            <EmptyState icon={Send} title="You have not shared anything yet.">
              Use New share above to share a vault, a folder or an item, or every item that matches conditions (a rule). You can also share from an item&apos;s or folder&apos;s menu in a vault.
            </EmptyState>
          ) : (
            sections.map(({ id, group: g, vault, rules: vaultRules }) => (
              <section key={id} aria-label={`Shared from ${vault?.meta.name ?? "a vault"}`} className="surface overflow-hidden">
                <h2 className="flex items-center gap-2.5 border-b border-line px-4 py-2.5 text-sm font-semibold">
                  {vault && <VaultEdge vault={vault} />}
                  {vault?.meta.name ?? "A vault you no longer have"}
                </h2>
                {vaultRules.length > 0 && (
                  <div className="border-b border-line">
                    <h3 className="bg-raised/60 px-4 py-1.5 text-xs font-semibold text-muted">Sharing rules</h3>
                    <ul aria-label="Sharing rules" className="divide-y divide-line">
                      {vaultRules.map((r) => (
                        <RuleRow
                          key={r.id}
                          rule={r}
                          vault={vault}
                          onSync={() => setRuleDialog({ kind: "sync", rule: r })}
                          onEdit={() => setRuleDialog({ kind: "edit", rule: r })}
                          onDelete={() => setRuleDialog({ kind: "delete", rule: r })}
                        />
                      ))}
                    </ul>
                  </div>
                )}
                {g && (g.vaultMembers.length > 0 || g.scopes.length > 0) && vaultRules.length > 0 && <h3 className="bg-raised/60 px-4 py-1.5 text-xs font-semibold text-muted">Shared</h3>}
                {g && (
                <table className="w-full text-left text-sm">
                  <thead className="sr-only">
                    <tr>
                      <th>Shared</th>
                      <th>People</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {g.vaultMembers.length > 0 && (
                      <tr>
                        <td className="w-2/5 px-4 py-3 align-top">
                          <span className="font-medium">The whole vault</span>
                          <span className="block text-xs text-muted">Every folder and item in it</span>
                        </td>
                        <td className="px-4 py-3">{people(g.vaultMembers)}</td>
                        <td className="w-px px-4 py-3 align-top">
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={Settings2}
                            aria-label={`Manage sharing of ${g.vault.meta.name}`}
                            onClick={() => {
                              setActiveVault(g.vault.id);
                              router.push("/vault?view=share");
                            }}
                          >
                            Manage
                          </Button>
                        </td>
                      </tr>
                    )}
                    {g.scopes.map((s) => {
                      const name = nameOf(g, s);
                      return (
                        <tr key={s.id}>
                          <td className="w-2/5 px-4 py-3 align-top">
                            <span className="flex items-center gap-2 font-medium">
                              {s.scopeType === "FOLDER" ? <Folder className="h-4 w-4 text-brand" aria-hidden /> : <KeyRound className="h-4 w-4 text-brand" aria-hidden />} {name}
                            </span>
                            <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                              {s.scopeType === "FOLDER" ? "Folder and everything in it" : "One item"}
                              {viaRule.has(s.scopeId) ? <Badge tone="info">via rule {viaRule.get(s.scopeId)}</Badge> : <Badge tone="neutral">direct</Badge>}
                            </span>
                          </td>
                          <td className="px-4 py-3">{people(s.members)}</td>
                          <td className="w-px px-4 py-3 align-top">
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={Settings2}
                              aria-label={`Manage sharing of ${name}`}
                              onClick={() => setTarget({ group: g, target: { scopeType: s.scopeType, scopeId: s.scopeId, name } })}
                            >
                              Manage
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                )}
              </section>
            ))
          )}

          {target && <ShareDialog vault={target.group.vault} data={target.group.data} target={target.target} onClose={() => setTarget(null)} onChanged={reload} />}
        </>
    </AppShell>
  );
}
