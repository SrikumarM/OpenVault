"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Button, Card, ErrorText } from "@/components/ui";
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
    <div className="mx-auto max-w-4xl space-y-4 p-4">
      <header className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Audit log</h1>
        <Link href="/vault" className="text-sm underline">
          Back to vault
        </Link>
      </header>
      <ErrorText error={error} />
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={failuresOnly} onChange={(e) => setFailuresOnly(e.target.checked)} /> Failures only
        </label>
        <Button variant="ghost" onClick={verify}>
          Verify integrity
        </Button>
        <a className="underline" href="/api/v1/audit/export?limit=500">
          Download CSV
        </a>
      </div>
      {integrity && (
        <p role="status" className="rounded-md border border-line bg-panel p-3 text-sm">
          {integrity}
        </p>
      )}
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-muted">
              <tr>
                <th className="py-1 pr-3">Time</th>
                <th className="pr-3">Who</th>
                <th className="pr-3">Action</th>
                <th className="pr-3">Result</th>
                <th>IP</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.seq} className="border-t border-line">
                  <td className="py-1 pr-3 whitespace-nowrap">{new Date(e.at).toLocaleString()}</td>
                  <td className="pr-3">{e.actor ?? "-"}</td>
                  <td className="pr-3">{e.action}</td>
                  <td className={e.outcome === "failure" ? "pr-3 text-danger" : "pr-3"}>{e.outcome}</td>
                  <td>{e.ip ?? "-"}</td>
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
    </div>
  );
}
