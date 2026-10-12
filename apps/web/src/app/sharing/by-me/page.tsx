"use client";

import { decryptShareRule, type OpenedVault } from "@pm/crypto";
import { CalendarClock, Folder, KeyRound, ListFilter, Plus, Send, Settings2, Share2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Badge, Button, EmptyState, ErrorText, PageHeader, TabStrip } from "@/components/ui";
import { VaultEdge } from "@/components/vault-edge";
import { api, ApiError } from "@/lib/api";
import { folderPath, loadVaultData, type VaultData } from "@/lib/items";
import { useSession } from "@/lib/session";
import { ShareDialog, type ShareTarget } from "../../vault/share-dialog";
import { NewShareDialog } from "./new-share";
import { RulesTab } from "./rules";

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

type Tab = "direct" | "rules";

/**
 * Everything I shared. "Shared directly": vault by vault, whole vaults, folders and items, and the shares that end soon.
 * "Shared by rules": rules that share the items matching conditions, with Sync for what matches later.
 */
export default function SharedByMe() {
  const router = useRouter();
  const { status, vaults, setActiveVault, account } = useSession();
  const [tab, setTabState] = useState<Tab>("direct");
  const [creating, setCreating] = useState(false);
  // Which rule shared an item, to say so next to the share.
  const [viaRule, setViaRule] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    try {
      if (window.sessionStorage.getItem("pm.byme.tab") === "rules") setTabState("rules");
    } catch {
      /* no storage */
    }
  }, []);
  const setTab = (t: Tab) => {
    setTabState(t);
    try {
      window.sessionStorage.setItem("pm.byme.tab", t);
    } catch {
      /* ignore */
    }
  };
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
      if (account) {
        const rules = await api<{ rules: { id: string; revision: number; ruleCt: string; items: string[] }[] }>("GET", "/share-rules").catch(() => ({ rules: [] }));
        const names = new Map<string, string>();
        for (const r of rules.rules) {
          const def = await decryptShareRule(account.accountKey, r).catch(() => null);
          if (def) for (const id of r.items) names.set(id, def.name);
        }
        setViaRule(names);
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load your shares");
    }
  }, [vaults, account]);
  useEffect(() => {
    if (status === "unlocked") void load();
  }, [status, load]);

  if (status !== "unlocked") return null;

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
            {m.email} {level(m)} {m.expiresAt && <span className="text-xs text-muted">until {new Date(m.expiresAt).toLocaleDateString()}</span>}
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
          tab === "direct" && (
            <Button icon={Plus} onClick={() => setCreating(true)}>
              New share
            </Button>
          )
        }
      />
      <TabStrip
        label="How it was shared"
        tabs={
          [
            ["direct", "Shared directly", Share2],
            ["rules", "Shared by rules", ListFilter],
          ] as const
        }
        value={tab}
        onChange={setTab}
      />
      <ErrorText error={error} />
      {creating && <NewShareDialog onClose={() => setCreating(false)} onChanged={load} />}
      {tab === "rules" ? (
        <RulesTab />
      ) : (
        <>
          {ending.length > 0 && (
            <section aria-label="Ending soon" className="rounded-lg border border-warn/40 bg-warn-soft/40 p-4">
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <CalendarClock className="h-4 w-4 text-warn" aria-hidden /> Ending within a week
              </h2>
              <ul className="space-y-1 text-sm">
                {ending.map(({ what, m }) => (
                  <li key={what + m.userId}>
                    <strong>{m.email}</strong> loses access to <strong>{what}</strong> on {new Date(m.expiresAt!).toLocaleDateString()}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {groups === null ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : groups.length === 0 ? (
            <EmptyState icon={Send} title="You have not shared anything yet.">
              Use New share above, or share a folder or an item from its menu in a vault. Shared by rules shares every item that matches conditions.
            </EmptyState>
          ) : (
            groups.map((g) => (
              <section key={g.vaultId} aria-label={`Shared from ${g.vault.meta.name}`} className="overflow-hidden rounded-lg border border-line bg-panel">
                <h2 className="flex items-center gap-2.5 border-b border-line px-4 py-2.5 text-sm font-semibold">
                  <VaultEdge vault={g.vault} />
                  {g.vault.meta.name}
                </h2>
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
                              {viaRule.has(s.scopeId) && <Badge tone="info">via rule {viaRule.get(s.scopeId)}</Badge>}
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
              </section>
            ))
          )}

          {target && <ShareDialog vault={target.group.vault} data={target.group.data} target={target.target} onClose={() => setTarget(null)} onChanged={load} />}
        </>
      )}
    </AppShell>
  );
}
