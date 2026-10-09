"use client";

import { AlarmClock, CalendarClock, CheckCircle2, Copy, KeyRound, Library, Link2Off, ShieldAlert, type LucideIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Avatar, Card, PageHeader, Spinner, StatCard } from "@/components/ui";
import { expiryState, linkOf, loadVaultData, secretsOf, type ItemRow, type VaultData } from "@/lib/items";
import { useSession } from "@/lib/session";

const YEAR_MS = 365 * 24 * 3600 * 1000;

function isWeak(p: string): boolean {
  if (p.length < 12) return true;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
  return classes < 3 || /^(.)\1+$/.test(p) || /password|qwerty|123456|letmein/i.test(p);
}

type Tone = "danger" | "warn" | "info" | "brand";
const TONE: Record<Tone, { chip: string; bar: string }> = {
  danger: { chip: "bg-danger-soft text-danger", bar: "bg-danger" },
  warn: { chip: "bg-warn-soft text-warn", bar: "bg-[rgb(var(--brass))]" },
  info: { chip: "bg-info-soft text-info", bar: "bg-info" },
  brand: { chip: "bg-brand-soft text-brand", bar: "bg-brand" },
};

/** A 0-100 ring. Each problem item costs points, so the number moves as soon as something is fixed. */
function ScoreRing({ score }: { score: number }) {
  const r = 52;
  const c = 2 * Math.PI * r;
  const color = score >= 80 ? "rgb(var(--ok))" : score >= 50 ? "rgb(var(--warn))" : "rgb(var(--danger))";
  return (
    <div className="relative h-36 w-36 shrink-0">
      <svg viewBox="0 0 120 120" className="-rotate-90" aria-hidden>
        <circle cx="60" cy="60" r={r} fill="none" stroke="rgb(var(--line))" strokeWidth="10" />
        <circle
          cx="60"
          cy="60"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - score / 100)}
          style={{ transition: "stroke-dashoffset 0.8s ease-out" }}
        />
      </svg>
      <div className="absolute inset-0 grid place-items-center text-center">
        <div>
          <p className="text-3xl font-bold leading-none">{score}</p>
          <p className="mt-1 text-xs text-muted">health score</p>
        </div>
      </div>
    </div>
  );
}

/** Everything here is computed in the browser after decryption; the server learns nothing about password quality. */
export default function Dashboard() {
  const router = useRouter();
  const { status, vaults } = useSession();
  const [rows, setRows] = useState<ItemRow[] | null>(null);
  const [templates, setTemplates] = useState<VaultData["templates"]>(new Map());

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);
  useEffect(() => {
    if (status !== "unlocked" || vaults.length === 0) return;
    Promise.all(vaults.map(loadVaultData)).then((all) => {
      setRows(all.flatMap((d) => [...d.items.values()]));
      setTemplates(new Map(all.flatMap((d) => [...d.templates])));
    });
  }, [status, vaults]);

  if (status !== "unlocked") return null;
  const items = rows ?? [];
  const secrets = new Map(items.map((r) => [r.id, secretsOf(r, r.templateId ? templates.get(r.templateId)?.def : null)] as const));
  const withPw = items.filter((r) => (secrets.get(r.id) ?? []).length > 0);
  const counts = new Map<string, number>();
  withPw.forEach((r) => (secrets.get(r.id) ?? []).forEach((p) => counts.set(p, (counts.get(p) ?? 0) + 1)));
  const weak = withPw.filter((r) => (secrets.get(r.id) ?? []).some(isWeak));
  const reused = withPw.filter((r) => (secrets.get(r.id) ?? []).some((p) => (counts.get(p) ?? 0) > 1));
  const old = withPw.filter((r) => Date.now() - new Date(r.updatedAt).getTime() > YEAR_MS);
  const noUrl = items.filter((r) => !linkOf(r, r.templateId ? templates.get(r.templateId)?.def : null));
  const expiring = items.filter((r) => expiryState(r.data.expiresAt) !== null);

  const problems = new Set([...weak, ...reused, ...old].map((r) => r.id)).size;
  const score = items.length === 0 ? 100 : Math.max(0, Math.round(100 - (problems / items.length) * 100));

  const Block = ({ title, list, hint, icon: Icon, tone }: { title: string; list: ItemRow[]; hint: string; icon: LucideIcon; tone: Tone }) => (
    <Card title={`${title} (${list.length})`} icon={Icon}>
      <p className="mb-3 text-sm text-muted">{hint}</p>
      <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-line">
        <div
          className={`h-full rounded-full transition-all duration-700 ${TONE[tone].bar}`}
          style={{ width: `${items.length ? Math.max(list.length ? 6 : 0, (list.length / items.length) * 100) : 0}%` }}
        />
      </div>
      <ul className="space-y-1.5 text-sm">
        {list.slice(0, 10).map((r) => (
          <li key={r.id} className="flex items-center gap-2">
            <Avatar name={r.data.title} size="sm" />
            <span className="truncate">{r.data.title}</span>
          </li>
        ))}
        {list.length === 0 && (
          <li className="flex items-center gap-1.5 text-ok">
            <CheckCircle2 className="h-4 w-4" aria-hidden /> None found.
          </li>
        )}
        {list.length > 10 && <li className="text-muted">and {list.length - 10} more</li>}
      </ul>
    </Card>
  );

  return (
    <AppShell>
      <PageHeader title="Security overview" subtitle="Calculated on this device after decryption. The server never sees it." />
      {rows === null ? (
        <p className="flex items-center gap-2 text-sm text-muted">
          <Spinner className="h-4 w-4" /> Analysing…
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-6 rounded-2xl border border-line bg-panel p-6">
            <ScoreRing score={score} />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="text-xl font-bold">{score >= 80 ? "Your vaults are in good shape" : score >= 50 ? "A few things need attention" : "Action recommended"}</p>
              <p className="text-sm text-muted">
                {items.length} items checked in {vaults.length} vault(s).
              </p>
              <div className="flex flex-wrap gap-2 pt-1 text-xs font-medium">
                {[
                  ["Weak", weak.length],
                  ["Reused", reused.length],
                  ["Old", old.length],
                ].map(([k, n]) => (
                  <span key={k} className="rounded-lg border border-line bg-raised px-3 py-1">
                    {k}: {n}
                  </span>
                ))}
              </div>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <StatCard label="Vaults" value={vaults.length} detail={`${vaults.filter((v) => v.owner === false).length} shared with you`} icon={Library} tone="brand" />
            <StatCard label="Items" value={items.length} detail={`${withPw.length} with a password`} icon={KeyRound} tone="ok" />
            <StatCard label="Weak or reused" value={new Set([...weak, ...reused].map((r) => r.id)).size} detail="Worth changing first" icon={ShieldAlert} tone="danger" />
            <StatCard label="Expiring" value={expiring.length} detail="Expired or within 30 days" icon={AlarmClock} tone="warn" />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Block title="Weak passwords" list={weak} hint="Shorter than 12 characters or too simple." icon={ShieldAlert} tone="danger" />
            <Block title="Reused passwords" list={reused} hint="The same password is used on several items." icon={Copy} tone="warn" />
            <Block title="Not changed in a year" list={old} hint="Consider rotating these." icon={CalendarClock} tone="info" />
            <Block title="Missing address" list={noUrl} hint="Items without a URL." icon={Link2Off} tone="brand" />
            <Block title="Expired or expiring soon" list={expiring} hint="Expired, or expiring within 30 days." icon={AlarmClock} tone="warn" />
          </div>
        </>
      )}
    </AppShell>
  );
}
