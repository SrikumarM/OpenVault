"use client";

import { CalendarClock, Folder, KeyRound, Send, Settings2, Vault as VaultIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Badge, Button, EmptyState, ErrorText, PageHeader } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { emptyVaultData, folderPath, loadVaultData, type VaultData } from "@/lib/items";
import { useSession } from "@/lib/session";
import { ShareDialog, type ShareTarget } from "../../vault/share-dialog";

interface Member {
  userId: string;
  email: string;
  level: "read" | "edit";
  expiresAt: string | null;
}
interface ByMe {
  vaultId: string | null;
  scopes: { id: string; scopeType: "FOLDER" | "ITEM"; scopeId: string; members: Member[] }[];
  vaultMembers: Member[];
}

const WEEK = 7 * 86_400_000;
const soon = (m: Member) => !!m.expiresAt && new Date(m.expiresAt).getTime() - Date.now() < WEEK;

/** Everything I shared: folders and items of my vault, the vault itself, and the shares that end soon. */
export default function SharedByMe() {
  const router = useRouter();
  const { status, vaults, setActiveVault } = useSession();
  const mine = vaults.find((v) => v.owner !== false) ?? null;
  const [byMe, setByMe] = useState<ByMe | null>(null);
  const [data, setData] = useState<VaultData>(emptyVaultData);
  const [target, setTarget] = useState<ShareTarget | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  const load = useCallback(async () => {
    if (!mine) return;
    try {
      const [b, d] = await Promise.all([api<ByMe>("GET", "/shared-by-me"), loadVaultData(mine)]);
      setByMe(b);
      setData(d);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load your shares");
    }
  }, [mine]);
  useEffect(() => {
    if (status === "unlocked") void load();
  }, [status, load]);

  if (status !== "unlocked") return null;

  const nameOf = (s: ByMe["scopes"][number]) => (s.scopeType === "FOLDER" ? folderPath(data.folders, s.scopeId) || "Folder" : (data.items.get(s.scopeId)?.data.title ?? "Item"));
  const rows = (byMe?.scopes ?? []).map((s) => ({ ...s, name: nameOf(s) }));
  const ending = [
    ...rows.flatMap((s) => s.members.filter(soon).map((m) => ({ what: s.name, m }))),
    ...(byMe?.vaultMembers ?? []).filter(soon).map((m) => ({ what: mine?.meta.name ?? "Your vault", m })),
  ];
  const level = (m: Member) => <Badge tone={m.level === "edit" ? "ok" : "neutral"}>{m.level === "edit" ? "Read and edit" : "Read only"}</Badge>;

  return (
    <AppShell>
      <PageHeader title="Shared by me" subtitle="Who can open what you shared, and until when. Removing someone also replaces the key they had." />
      <ErrorText error={error} />

      {ending.length > 0 && (
        <section aria-label="Ending soon" className="rounded-2xl border border-warn/40 bg-warn-soft/40 p-4">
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

      {byMe === null ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : rows.length === 0 && byMe.vaultMembers.length === 0 ? (
        <EmptyState icon={Send} title="You have not shared anything yet.">
          Share a folder or an item from its menu in your vault, or the whole vault with the Share button.
        </EmptyState>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-line bg-raised/60 text-xs text-muted">
              <tr>
                <th className="px-4 py-2.5 font-semibold">Shared</th>
                <th className="px-4 py-2.5 font-semibold">People</th>
                <th className="w-px px-4 py-2.5" aria-label="Actions" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {byMe.vaultMembers.length > 0 && mine && (
                <tr>
                  <td className="px-4 py-3 align-top">
                    <span className="flex items-center gap-2 font-medium">
                      <VaultIcon className="h-4 w-4 text-brand" aria-hidden /> {mine.meta.name}
                    </span>
                    <span className="text-xs text-muted">The whole vault</span>
                  </td>
                  <td className="px-4 py-3">
                    <ul className="space-y-1">
                      {byMe.vaultMembers.map((m) => (
                        <li key={m.userId} className="flex flex-wrap items-center gap-2">
                          {m.email} {level(m)} {m.expiresAt && <span className="text-xs text-muted">until {new Date(m.expiresAt).toLocaleDateString()}</span>}
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td className="px-4 py-3 align-top">
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={Settings2}
                      onClick={() => {
                        setActiveVault(mine.id);
                        router.push("/vault?view=share");
                      }}
                    >
                      Manage
                    </Button>
                  </td>
                </tr>
              )}
              {rows.map((s) => (
                <tr key={s.id}>
                  <td className="px-4 py-3 align-top">
                    <span className="flex items-center gap-2 font-medium">
                      {s.scopeType === "FOLDER" ? <Folder className="h-4 w-4 text-brand" aria-hidden /> : <KeyRound className="h-4 w-4 text-brand" aria-hidden />} {s.name}
                    </span>
                    <span className="text-xs text-muted">{s.scopeType === "FOLDER" ? "Folder and everything in it" : "One item"}</span>
                  </td>
                  <td className="px-4 py-3">
                    {s.members.length === 0 ? (
                      <span className="text-muted">Nobody any more</span>
                    ) : (
                      <ul className="space-y-1">
                        {s.members.map((m) => (
                          <li key={m.userId} className="flex flex-wrap items-center gap-2">
                            {m.email} {level(m)} {m.expiresAt && <span className="text-xs text-muted">until {new Date(m.expiresAt).toLocaleDateString()}</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                  <td className="px-4 py-3 align-top">
                    <Button size="sm" variant="ghost" icon={Settings2} aria-label={`Manage sharing of ${s.name}`} onClick={() => setTarget({ scopeType: s.scopeType, scopeId: s.scopeId, name: s.name })}>
                      Manage
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {target && mine && <ShareDialog vault={mine} data={data} target={target} onClose={() => setTarget(null)} onChanged={load} />}
    </AppShell>
  );
}
