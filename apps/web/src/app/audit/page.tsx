"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Download, ShieldCheck } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { Badge, Button, Card, ErrorText, Notice, PageHeader } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { RetentionCard } from "./retention";

interface AuditEvent {
  seq: string;
  at: string;
  actor: string | null;
  action: string;
  resource: string | null;
  outcome: string;
  ip: string | null;
}

export default function Audit() {
  const router = useRouter();
  const { status } = useSession();
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [more, setMore] = useState(false);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [integrity, setIntegrity] = useState<string | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  const load = useCallback(
    async (before?: string) => {
      setError(null);
      try {
        const q = new URLSearchParams({ limit: "50", ...(before ? { before } : {}), ...(failuresOnly ? { outcome: "failure" } : {}) });
        const r = await api<{ events: AuditEvent[]; hasMore: boolean }>("GET", `/audit?${q}`);
        setEvents((prev) => (before ? [...prev, ...r.events] : r.events));
        setMore(r.hasMore);
      } catch (e) {
        setError(e instanceof ApiError && e.status === 403 ? "You do not have permission to view the audit log." : "Could not load the audit log.");
      }
    },
    [failuresOnly],
  );
  useEffect(() => {
    if (status === "unlocked") load();
  }, [status, load]);

  async function verify() {
    const r = await api<{ intact: boolean; brokenAt: string | null }>("GET", "/audit/verify");
    setIntegrity(r.intact ? "The audit chain is intact." : `The chain is broken at event ${r.brokenAt}. Records were altered or removed.`);
  }

  if (status !== "unlocked") return null;
  return (
    <AppShell>
      <PageHeader title="Audit log" subtitle="A tamper-evident record of security-relevant actions." />
      <ErrorText error={error} />
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-line bg-panel px-3 py-2 shadow-sm hover:border-brand/40">
          <input type="checkbox" className="accent-brand" checked={failuresOnly} onChange={(e) => setFailuresOnly(e.target.checked)} /> Failures only
        </label>
        <Button variant="soft" icon={ShieldCheck} onClick={verify}>
          Verify integrity
        </Button>
        <a
          className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-panel px-3.5 py-2 text-sm font-medium shadow-sm transition hover:border-brand/40 hover:bg-brand-soft hover:text-brand"
          href="/api/v1/audit/export?limit=500"
        >
          <Download className="h-4 w-4" aria-hidden /> Download CSV
        </a>
      </div>
      {integrity && (
        <Notice tone="ok">{integrity}</Notice>
      )}
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-muted">
              <tr>
                <th className="py-2 pr-3 font-semibold">Time</th>
                <th className="pr-3 font-semibold">Who</th>
                <th className="pr-3 font-semibold">Action</th>
                <th className="pr-3 font-semibold">Result</th>
                <th className="font-semibold">IP</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.seq} className="border-t border-line transition hover:bg-brand-soft/50">
                  <td className="whitespace-nowrap py-2.5 pr-3 text-muted">{new Date(e.at).toLocaleString()}</td>
                  <td className="pr-3">{e.actor ?? "-"}</td>
                  <td className="pr-3 font-mono text-xs">{e.action}</td>
                  <td className="pr-3">
                    <Badge tone={e.outcome === "failure" ? "danger" : "ok"}>{e.outcome}</Badge>
                  </td>
                  <td className="font-mono text-xs text-muted">{e.ip ?? "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {more && (
          <Button variant="ghost" className="mt-3" onClick={() => load(events[events.length - 1]?.seq)}>
            Load older
          </Button>
        )}
      </Card>
      <RetentionCard />
    </AppShell>
  );
}
