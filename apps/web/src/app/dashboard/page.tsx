"use client";

import { EntityIcon } from "@/components/entity-icon";
import type { OpenedVault, TemplateDef } from "@pm/crypto";
import { clsx } from "clsx";
import { AlarmClock, ArrowUpRight, Building2, Calendar, CalendarDays, CalendarRange, CheckCircle2, KeyRound, ShieldAlert, TriangleAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Button, Spinner, TabStrip } from "@/components/ui";
import { tint, vaultColor } from "@/components/vault-edge";
import { expiryState, linkOf, loadVaultData, secretsOf, subtitleOf, type ItemRow } from "@/lib/items";
import { useSession } from "@/lib/session";
import { useCan } from "@/lib/manifest";
import { OrgOverview } from "./org-overview";
import { Tile } from "./tile";

const DAY = 86_400_000;
const YEAR_MS = 365 * DAY;

function isWeak(p: string): boolean {
  if (p.length < 12) return true;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
  return classes < 3 || /^(.)\1+$/.test(p) || /password|qwerty|123456|letmein/i.test(p);
}

type Range = "7d" | "30d" | "12m";
const RANGES = [
  ["7d", "7 days", CalendarDays],
  ["30d", "30 days", CalendarRange],
  ["12m", "12 months", Calendar],
] as const;

interface Row extends ItemRow {
  vault: OpenedVault;
  tpl: TemplateDef | null;
}

const rel = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
function ago(iso: string): string {
  const d = (new Date(iso).getTime() - Date.now()) / 1000;
  const a = Math.abs(d);
  if (a < 60) return rel.format(Math.round(d), "second");
  if (a < 3600) return rel.format(Math.round(d / 60), "minute");
  if (a < 86_400) return rel.format(Math.round(d / 3600), "hour");
  if (a < 30 * 86_400) return rel.format(Math.round(d / 86_400), "day");
  if (a < 365 * 86_400) return rel.format(Math.round(d / (30 * 86_400)), "month");
  return rel.format(Math.round(d / (365 * 86_400)), "year");
}
const greeting = () => {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
};

/** Buckets of "items last changed" for the chosen range: days for 7 and 30 days, months for a year. */
function buckets(rows: Row[], range: Range): { label: string; long: string; n: number }[] {
  const now = new Date();
  if (range === "12m") {
    const out = Array.from({ length: 12 }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - 11 + i, 1);
      return {
        start: d,
        label: d.toLocaleDateString(undefined, { month: "short" }),
        long: d.toLocaleDateString(undefined, {
          month: "long",
          year: "numeric",
        }),
        n: 0,
      };
    });
    for (const r of rows) {
      const t = new Date(r.updatedAt);
      const i = (t.getFullYear() - out[0]!.start.getFullYear()) * 12 + t.getMonth() - out[0]!.start.getMonth();
      if (i >= 0 && i < 12) out[i]!.n++;
    }
    return out;
  }
  const days = range === "7d" ? 7 : 30;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const out = Array.from({ length: days }, (_, i) => {
    const d = new Date(today - (days - 1 - i) * DAY);
    return {
      label: d.toLocaleDateString(undefined, days === 7 ? { weekday: "short" } : { day: "numeric", month: "short" }),
      long: d.toLocaleDateString(undefined, {
        weekday: "long",
        day: "numeric",
        month: "long",
      }),
      n: 0,
    };
  });
  for (const r of rows) {
    const i = days - 1 - Math.floor((today - new Date(new Date(r.updatedAt).toDateString()).getTime()) / DAY);
    if (i >= 0 && i < days) out[i]!.n++;
  }
  return out;
}

/**
 * Single-series area chart of how many items were last changed in each period. One hue (vault green) as a 2px line over
 * a 10% wash, recessive gridlines, a crosshair that snaps to the nearest period with a readout, and the same values in
 * a table for screen readers. Arrow keys move the crosshair when the chart has focus.
 */
function ChangesChart({ data }: { data: { label: string; long: string; n: number }[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(640);
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, e!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = 220;
  const pad = { l: 32, r: 12, t: 12, b: 28 };
  const max = Math.max(4, ...data.map((d) => d.n));
  const step = Math.ceil(max / 4);
  const top = step * 4;
  const x = (i: number) => pad.l + (data.length === 1 ? 0 : (i / (data.length - 1)) * (w - pad.l - pad.r));
  const y = (n: number) => pad.t + (1 - n / top) * (H - pad.t - pad.b);
  const pts = data.map((d, i) => [x(i), y(d.n)] as const);
  // A gently smoothed line (monotone enough for counts), and the wash closed down to the baseline.
  const line = pts.map(([px, py], i) => (i === 0 ? `M${px},${py}` : `C${(pts[i - 1]![0] + px) / 2},${pts[i - 1]![1]} ${(pts[i - 1]![0] + px) / 2},${py} ${px},${py}`)).join(" ");
  const area = `${line} L${x(data.length - 1)},${y(0)} L${x(0)},${y(0)} Z`;
  const every = Math.ceil(data.length / 8);
  const pick = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    const rel = clientX - r.left - pad.l;
    const i = Math.round((rel / (w - pad.l - pad.r)) * (data.length - 1));
    setAt(Math.min(data.length - 1, Math.max(0, i)));
  };
  const cur = at !== null ? data[at] : null;
  return (
    <div ref={box} className="relative">
      <svg
        width={w}
        height={H}
        role="img"
        aria-label="Items changed per period"
        tabIndex={0}
        className="block rounded-lg focus-visible:outline-2"
        onPointerMove={(e) => pick(e.clientX)}
        onPointerLeave={() => setAt(null)}
        onFocus={() => setAt(data.length - 1)}
        onBlur={() => setAt(null)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") setAt((a) => Math.max(0, (a ?? data.length) - 1));
          else if (e.key === "ArrowRight") setAt((a) => Math.min(data.length - 1, (a ?? -1) + 1));
        }}
      >
        {[0, 1, 2, 3, 4].map((k) => (
          <g key={k}>
            <line x1={pad.l} x2={w - pad.r} y1={y(step * k)} y2={y(step * k)} stroke="rgb(var(--line))" strokeWidth={1} strokeDasharray={k === 0 ? undefined : "2 4"} />
            <text x={pad.l - 8} y={y(step * k)} dy="0.32em" textAnchor="end" className="fill-muted text-[11px] tabular-nums">
              {step * k}
            </text>
          </g>
        ))}
        <path d={area} fill="rgb(var(--brand) / 0.1)" />
        <path d={line} fill="none" stroke="rgb(var(--brand))" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {data.map((d, i) =>
          (i % every === 0 && data.length - 1 - i >= Math.ceil(every * 0.6)) || i === data.length - 1 ? (
            <text key={i} x={x(i)} y={H - 8} textAnchor={i === 0 ? "start" : i === data.length - 1 ? "end" : "middle"} className="fill-muted text-[11px]">
              {d.label}
            </text>
          ) : null,
        )}
        {cur && at !== null && (
          <g aria-hidden>
            <line x1={x(at)} x2={x(at)} y1={pad.t} y2={y(0)} stroke="rgb(var(--ink) / 0.35)" strokeWidth={1} />
            <circle cx={x(at)} cy={y(cur.n)} r={5} fill="rgb(var(--brand))" stroke="rgb(var(--panel))" strokeWidth={2} />
          </g>
        )}
      </svg>
      {cur && at !== null && (
        <div
          role="status"
          className="pointer-events-none absolute top-1 rounded-xl bg-panel px-3 py-2 text-xs shadow-lift ring-1 ring-line/80"
          style={{ left: Math.min(Math.max(x(at) - 70, 0), w - 150) }}
        >
          <p className="text-base font-extrabold tabular-nums">
            {cur.n} {cur.n === 1 ? "item" : "items"}
          </p>
          <p className="flex items-center gap-1.5 text-muted">
            <span className="inline-block h-0.5 w-3 rounded bg-brand" aria-hidden /> changed, {cur.long}
          </p>
        </div>
      )}
      <table className="sr-only">
        <caption>Items last changed per period</caption>
        <tbody>
          {data.map((d) => (
            <tr key={d.long}>
              <th scope="row">{d.long}</th>
              <td>{d.n}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A small 0-100 ring for the headline tile. Status colour, always with the number and a word beside it. */
function MiniRing({ score }: { score: number }) {
  const r = 20;
  const c = 2 * Math.PI * r;
  const color = score >= 80 ? "rgb(var(--ok))" : score >= 50 ? "rgb(var(--warn))" : "rgb(var(--danger))";
  return (
    <svg viewBox="0 0 48 48" className="h-12 w-12 -rotate-90" aria-hidden>
      <circle cx="24" cy="24" r={r} fill="none" stroke="rgb(var(--line))" strokeWidth="5" />
      <circle
        cx="24"
        cy="24"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="5"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - score / 100)}
        style={{ transition: "stroke-dashoffset 0.8s ease-out" }}
      />
    </svg>
  );
}

type Issue = "Weak" | "Reused" | "Expired" | "Expires soon" | "Not changed in a year";
const ISSUE_DOT: Record<Issue, string> = {
  Weak: "bg-danger",
  Reused: "bg-[rgb(var(--brass))]",
  Expired: "bg-danger",
  "Expires soon": "bg-[rgb(var(--brass))]",
  "Not changed in a year": "bg-info",
};

/**
 * The overview, everything computed in this browser after decryption (the server learns nothing about password
 * quality): a greeting, four headline tiles, when items changed, how they spread over vaults, what needs attention,
 * a few plain-language findings, and the latest changes.
 */
export default function Dashboard() {
  const router = useRouter();
  const { status, vaults, email, setActiveVault } = useSession();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [range, setRange] = useState<Range>("30d");
  // People who may see the people list also get the organization's figures, on a tab of their own.
  const canOrg = useCan("overview.action.org_stats");
  const [view, setViewState] = useState<"mine" | "org">("mine");
  useEffect(() => {
    try {
      if (window.sessionStorage.getItem("pm.dashboard") === "org") setViewState("org");
    } catch {
      /* no storage: start with your own */
    }
  }, []);
  const setView = (v: "mine" | "org") => {
    setViewState(v);
    try {
      window.sessionStorage.setItem("pm.dashboard", v);
    } catch {
      /* ignore */
    }
  };

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);
  useEffect(() => {
    if (status !== "unlocked") return;
    if (vaults.length === 0) return setRows([]);
    Promise.all(vaults.map(async (v) => ({ v, d: await loadVaultData(v) }))).then((all) =>
      setRows(
        all.flatMap(({ v, d }) =>
          [...d.items.values()].map((r) => ({
            ...r,
            vault: v,
            tpl: r.templateId ? (d.templates.get(r.templateId)?.def ?? null) : null,
          })),
        ),
      ),
    );
  }, [status, vaults]);

  const a = useMemo(() => {
    const items = rows ?? [];
    const secrets = new Map(items.map((r) => [r.id, secretsOf(r, r.tpl)] as const));
    const withPw = items.filter((r) => (secrets.get(r.id) ?? []).length > 0);
    const counts = new Map<string, number>();
    withPw.forEach((r) => (secrets.get(r.id) ?? []).forEach((p) => counts.set(p, (counts.get(p) ?? 0) + 1)));
    const issues = new Map<string, Issue>();
    const note = (r: Row, i: Issue) => !issues.has(r.id) && issues.set(r.id, i);
    const weak = withPw.filter((r) => (secrets.get(r.id) ?? []).some(isWeak));
    const reused = withPw.filter((r) => (secrets.get(r.id) ?? []).some((p) => (counts.get(p) ?? 0) > 1));
    const expired = items.filter((r) => expiryState(r.data.expiresAt) === "expired");
    const soon = items.filter((r) => expiryState(r.data.expiresAt) === "soon");
    const old = withPw.filter((r) => Date.now() - new Date(r.updatedAt).getTime() > YEAR_MS);
    weak.forEach((r) => note(r, "Weak"));
    expired.forEach((r) => note(r, "Expired"));
    reused.forEach((r) => note(r, "Reused"));
    soon.forEach((r) => note(r, "Expires soon"));
    old.forEach((r) => note(r, "Not changed in a year"));
    const problems = new Set([...weak, ...reused, ...old].map((r) => r.id)).size;
    const score = items.length === 0 ? 100 : Math.max(0, Math.round(100 - (problems / items.length) * 100));
    const noUrl = items.filter((r) => !linkOf(r, r.tpl));
    return {
      items,
      withPw,
      weak,
      reused,
      expired,
      soon,
      old,
      issues,
      score,
      noUrl,
    };
  }, [rows]);

  if (status !== "unlocked") return null;
  const name = (email ?? "").split("@")[0] || "there";
  const since = Date.now() - (range === "7d" ? 7 : range === "30d" ? 30 : 365) * DAY;
  const changedInRange = a.items.filter((r) => new Date(r.updatedAt).getTime() >= since);
  const rangeWord = range === "7d" ? "7 days" : range === "30d" ? "30 days" : "12 months";
  const byVault = vaults.map((v) => ({ v, n: a.items.filter((r) => r.vault.id === v.id).length })).sort((x, y) => y.n - x.n);
  const maxVault = Math.max(1, ...byVault.map((b) => b.n));
  const attention = a.items.filter((r) => a.issues.has(r.id)).sort((x, y) => x.updatedAt.localeCompare(y.updatedAt));
  const recent = [...a.items].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt)).slice(0, 6);
  const openItem = (r: Row) => {
    setActiveVault(r.vault.id);
    router.push(`/vault?q=${encodeURIComponent(r.data.title)}`);
  };

  const insights: { ok: boolean; text: React.ReactNode }[] = [
    a.weak.length === 0
      ? {
          ok: true,
          text: <>Every password is at least 12 characters and mixes character types.</>,
        }
      : {
          ok: false,
          text: (
            <>
              <strong>{a.weak.length}</strong> {a.weak.length === 1 ? "password is" : "passwords are"} short or simple. Generate new ones.
            </>
          ),
        },
    a.reused.length === 0
      ? { ok: true, text: <>No password is used twice.</> }
      : {
          ok: false,
          text: (
            <>
              <strong>{a.reused.length}</strong> items share a password with another item.
            </>
          ),
        },
    a.expired.length + a.soon.length === 0
      ? { ok: true, text: <>Nothing has expired or expires within 30 days.</> }
      : {
          ok: false,
          text: (
            <>
              <strong>{a.expired.length + a.soon.length}</strong> items have expired or expire within 30 days.
            </>
          ),
        },
    a.noUrl.length === 0
      ? {
          ok: true,
          text: <>Every item has a website, so it is easy to find and fill.</>,
        }
      : {
          ok: false,
          text: (
            <>
              <strong>{a.noUrl.length}</strong> {a.noUrl.length === 1 ? "item has" : "items have"} no website address.
            </>
          ),
        },
  ];

  return (
    <AppShell>
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-[28px] font-extrabold leading-tight">
            {greeting()}, {name}
          </h1>
          <p className="mt-1 text-sm text-muted">
            {canOrg && view === "org"
              ? "Here is how your organization looks today: people, sign-in and sharing, in numbers."
              : "Here is how your vaults look today. Worked out on this device; the server never sees it."}
          </p>
        </div>
      </header>

      {canOrg && (
        <TabStrip
          label="Dashboard"
          tabs={
            [
              ["mine", "Your vaults", KeyRound],
              ["org", "Organization", Building2],
            ] as const
          }
          value={view}
          onChange={setView}
        />
      )}

      {canOrg && view === "org" ? (
        <OrgOverview />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <TabStrip label="Time range" tabs={RANGES} value={range} onChange={setRange} />
            <p className="text-xs text-muted">Changes and activity below cover the last {rangeWord}.</p>
          </div>

          {rows === null ? (
            <p className="flex items-center gap-2 text-sm text-muted">
              <Spinner className="h-4 w-4" /> Checking your items…
            </p>
          ) : (
            <>
              <section aria-label="Headline figures" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <Tile
                  label="Health score"
                  value={a.score}
                  foot={a.score >= 80 ? "In good shape" : a.score >= 50 ? "A few things need attention" : "Action recommended"}
                  extra={<MiniRing score={a.score} />}
                />
                <Tile
                  label="Items"
                  value={a.items.length}
                  foot={
                    <>
                      <span className="font-semibold text-ok">+{changedInRange.length}</span> changed in the last {rangeWord}, in {vaults.length}{" "}
                      {vaults.length === 1 ? "vault" : "vaults"}
                    </>
                  }
                  icon={KeyRound}
                  tone="bg-brand-soft text-brand"
                />
                <Tile
                  label="Weak or reused"
                  value={new Set([...a.weak, ...a.reused].map((r) => r.id)).size}
                  foot={
                    a.withPw.length
                      ? `${Math.round((new Set([...a.weak, ...a.reused].map((r) => r.id)).size / a.withPw.length) * 100)}% of items with a password`
                      : "No passwords yet"
                  }
                  icon={ShieldAlert}
                  tone="bg-danger-soft text-danger"
                />
                <Tile
                  label="Expiring"
                  value={a.expired.length + a.soon.length}
                  foot={`${a.expired.length} expired, ${a.soon.length} within 30 days`}
                  icon={AlarmClock}
                  tone="bg-warn-soft text-warn"
                />
              </section>

              <div className="grid gap-4 xl:grid-cols-3">
                <section aria-labelledby="chg" className="surface p-5 xl:col-span-2">
                  <div className="mb-4 flex items-baseline justify-between gap-3">
                    <h2 id="chg" className="text-[17px] font-bold">
                      Items changed
                    </h2>
                    <p className="text-xs text-muted">
                      {changedInRange.length} in the last {rangeWord}
                    </p>
                  </div>
                  <ChangesChart data={buckets(a.items, range)} />
                </section>

                <section aria-labelledby="byv" className="surface p-5">
                  <div className="mb-4 flex items-baseline justify-between gap-3">
                    <h2 id="byv" className="text-[17px] font-bold">
                      Items per vault
                    </h2>
                    <button type="button" onClick={() => router.push("/vaults")} className="inline-flex items-center gap-1 text-xs font-semibold text-brand hover:underline">
                      All vaults <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </div>
                  <ul className="space-y-4">
                    {byVault.slice(0, 6).map(({ v, n }) => (
                      <li key={v.id}>
                        <div className="mb-1.5 flex items-center justify-between gap-3 text-sm">
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              aria-hidden
                              className="grid h-5 w-5 shrink-0 place-items-center rounded-md text-[10px] font-extrabold text-white"
                              style={{ background: tint(vaultColor(v)) }}
                            >
                              {(v.meta.name[0] ?? "?").toUpperCase()}
                            </span>
                            <span className="truncate font-medium">{v.meta.name}</span>
                          </span>
                          <span className="font-semibold tabular-nums">{n}</span>
                        </div>
                        <div className="h-1.5 rounded-full bg-raised" aria-hidden>
                          <div
                            className="h-full rounded-full bg-brand transition-all duration-700"
                            style={{
                              width: `${n ? Math.max(4, (n / maxVault) * 100) : 0}%`,
                            }}
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              </div>

              <div className="grid gap-4 xl:grid-cols-3">
                <section aria-labelledby="att" className="surface overflow-hidden xl:col-span-2">
                  <div className="flex items-baseline justify-between gap-3 p-5 pb-3">
                    <div>
                      <h2 id="att" className="text-[17px] font-bold">
                        Needs attention
                      </h2>
                      <p className="text-xs text-muted">Oldest first. Open an item to change it.</p>
                    </div>
                    <p className="text-xs font-semibold text-muted">{attention.length} items</p>
                  </div>
                  {attention.length === 0 ? (
                    <p className="flex items-center gap-2 px-5 pb-6 text-sm text-ok">
                      <CheckCircle2 className="h-4 w-4" aria-hidden /> Nothing needs attention. Well kept.
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[36rem] text-left text-sm">
                        <thead className="text-xs text-muted">
                          <tr className="border-y border-line bg-raised/60">
                            <th scope="col" className="px-5 py-2.5 font-semibold">
                              Item
                            </th>
                            <th scope="col" className="px-3 py-2.5 font-semibold">
                              Vault
                            </th>
                            <th scope="col" className="px-3 py-2.5 font-semibold">
                              Issue
                            </th>
                            <th scope="col" className="px-3 py-2.5 font-semibold">
                              Last changed
                            </th>
                            <th scope="col" className="px-5 py-2.5">
                              <span className="sr-only">Open</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-line">
                          {attention.slice(0, 8).map((r) => {
                            const issue = a.issues.get(r.id)!;
                            return (
                              <tr key={r.id} className="transition hover:bg-raised/60">
                                <td className="px-5 py-3">
                                  <span className="flex min-w-0 items-center gap-3">
                                    <EntityIcon icon={r.data.icon} name={r.data.title} size="sm" />
                                    <span className="min-w-0">
                                      <span className="block truncate font-semibold">{r.data.title}</span>
                                      <span className="block truncate text-xs text-muted">{subtitleOf(r, r.tpl) || "No username"}</span>
                                    </span>
                                  </span>
                                </td>
                                <td className="px-3 py-3">
                                  <span className="flex items-center gap-2">
                                    <span
                                      aria-hidden
                                      className="h-2.5 w-2.5 shrink-0 rounded-[4px]"
                                      style={{
                                        background: tint(vaultColor(r.vault)),
                                      }}
                                    />
                                    <span className="truncate">{r.vault.meta.name}</span>
                                  </span>
                                </td>
                                <td className="px-3 py-3">
                                  <span className="inline-flex items-center gap-2 whitespace-nowrap rounded-full bg-raised px-2.5 py-1 text-xs font-semibold ring-1 ring-line">
                                    <span aria-hidden className={clsx("h-2 w-2 rounded-full", ISSUE_DOT[issue])} />
                                    {issue}
                                  </span>
                                </td>
                                <td className="whitespace-nowrap px-3 py-3 text-muted">{ago(r.updatedAt)}</td>
                                <td className="px-5 py-3 text-right">
                                  <Button size="sm" variant="ghost" onClick={() => openItem(r)} aria-label={`Open ${r.data.title}`}>
                                    Open
                                  </Button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                <div className="space-y-4">
                  <section aria-labelledby="ins" className="surface p-5">
                    <h2 id="ins" className="mb-3 text-[17px] font-bold">
                      Insights
                    </h2>
                    <ul className="space-y-2">
                      {insights.map((i, k) => (
                        <li key={k} className={clsx("flex items-start gap-2.5 rounded-xl px-3 py-2.5 text-[13px]", i.ok ? "bg-ok-soft/70" : "bg-warn-soft/80")}>
                          {i.ok ? (
                            <CheckCircle2 className="mt-px h-4 w-4 shrink-0 text-ok" aria-label="Fine" />
                          ) : (
                            <TriangleAlert className="mt-px h-4 w-4 shrink-0 text-warn" aria-label="Needs attention" />
                          )}
                          <span>{i.text}</span>
                        </li>
                      ))}
                    </ul>
                  </section>

                  <section aria-labelledby="act" className="surface p-5">
                    <h2 id="act" className="mb-3 text-[17px] font-bold">
                      Recent changes
                    </h2>
                    {recent.length === 0 ? (
                      <p className="text-sm text-muted">No items yet. Add your first one to see it here.</p>
                    ) : (
                      <ol className="relative space-y-4 before:absolute before:bottom-2 before:left-4 before:top-2 before:w-px before:bg-line">
                        {recent.map((r) => (
                          <li key={r.id} className="relative flex items-center gap-3">
                            <EntityIcon icon={r.data.icon} name={r.data.title} size="sm" />
                            <button type="button" onClick={() => openItem(r)} className="min-w-0 flex-1 text-left">
                              <span className="block truncate text-[13.5px] font-semibold hover:text-brand">{r.data.title}</span>
                              <span className="block truncate text-xs text-muted">
                                Changed in {r.vault.meta.name}, {ago(r.updatedAt)}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ol>
                    )}
                  </section>
                </div>
              </div>
            </>
          )}
        </>
      )}
    </AppShell>
  );
}
