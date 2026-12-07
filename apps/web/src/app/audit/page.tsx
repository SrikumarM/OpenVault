"use client";

import { clsx } from "clsx";
import { ArrowDownUp, ChevronDown, ChevronRight, Download, ShieldCheck, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { Fragment, useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Button, ErrorText, Notice, PageHeader, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { AUDIT_CATEGORIES, describeAction } from "@/lib/audit-actions";
import { useSession } from "@/lib/session";
import { Pagination, PER_PAGE } from "./pagination";
import { formatDateTime } from "@/lib/format";
import { TimeZoneTag } from "@/components/time-zone";
import { withBase } from "@/lib/base-path";
import { AuditEventDetails, type AuditEventFull } from "./event-details";

type AuditEvent = AuditEventFull;

/** The filters, as they appear in the page address (so a filtered view can be bookmarked or linked to). */
interface Filters {
  actor: string;
  category: string;
  outcome: "" | "success" | "failure" | "denied";
  from: string;
  to: string;
  resource: string;
  order: "desc" | "asc";
}
const NONE: Filters = { actor: "", category: "", outcome: "", from: "", to: "", resource: "", order: "desc" };

/** Reads the filters from the address. `action=` (a raw prefix list, as the dashboard links) is matched to a category or kept. */
function fromUrl(): Filters & { action: string; page: number; per: number } {
  const p = new URLSearchParams(window.location.search);
  const outcome = p.get("outcome");
  return {
    actor: p.get("actor") ?? "",
    category: p.get("category") ?? "",
    outcome: outcome === "success" || outcome === "failure" || outcome === "denied" ? outcome : "",
    from: p.get("from") ?? "",
    to: p.get("to") ?? "",
    resource: p.get("resource") ?? "",
    order: p.get("order") === "asc" ? "asc" : "desc",
    action: p.get("action") ?? "",
    page: Math.max(1, Number(p.get("page")) || 1),
    per: PER_PAGE.includes(Number(p.get("per"))) ? Number(p.get("per")) : 50,
  };
}

const RESULT: Record<AuditEvent["outcome"], { label: string; dot: string }> = {
  success: { label: "Success", dot: "bg-ok" },
  failure: { label: "Failure", dot: "bg-danger" },
  denied: { label: "Denied", dot: "bg-[rgb(var(--brass))]" },
};

/** "user:…" shows the person; other things are named in your browser when you hold their vault, else by kind. */
const aboutText = (e: AuditEvent) => {
  if (!e.resource) return "–";
  if (e.resourceLabel) return e.resourceLabel;
  const [kind, id] = e.resource.split(":");
  return id && /^[0-9a-f-]{36}$/.test(id) ? `${kind} ${id.slice(0, 8)}` : e.resource;
};

export default function Audit() {
  const router = useRouter();
  const { status } = useSession();
  const [f, setF] = useState<Filters>(NONE);
  // What is typed in "Who" applies after a pause, not on every key.
  const [actorDraft, setActorDraft] = useState("");
  const [rawAction, setRawAction] = useState("");
  const [ready, setReady] = useState(false);
  const [people, setPeople] = useState<string[]>([]);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  // Page by page: the page and how many per page are in the address with the filters.
  const [page, setPage] = useState(1);
  const [per, setPer] = useState(50);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [integrity, setIntegrity] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);
  useEffect(() => {
    const u = fromUrl();
    const { action, page: p, per: n, ...rest } = u;
    setF(rest);
    setPage(p);
    setPer(n);
    setActorDraft(rest.actor);
    setRawAction(action);
    setReady(true);
  }, []);
  // Emails to pick from, when you may see the people list.
  useEffect(() => {
    if (status !== "unlocked") return;
    api<{ users: { email: string }[] }>("GET", "/admin/users").then((r) => setPeople(r.users.map((u) => u.email)), () => setPeople([]));
  }, [status]);

  const query = useCallback(
    (extra: Record<string, string> = {}) => {
      const category = AUDIT_CATEGORIES.find((c) => c.key === f.category);
      const q = new URLSearchParams({
        ...(f.actor.trim() ? { actor: f.actor.trim().toLowerCase() } : {}),
        ...(category ? { action: category.prefixes.join(",") } : rawAction ? { action: rawAction } : {}),
        ...(f.outcome ? { outcome: f.outcome } : {}),
        ...(f.from ? { from: new Date(`${f.from}T00:00:00`).toISOString() } : {}),
        ...(f.to ? { to: new Date(`${f.to}T23:59:59.999`).toISOString() } : {}),
        ...(f.resource ? { resource: f.resource } : {}),
        ...(f.order === "asc" ? { order: "asc" } : {}),
        ...extra,
      });
      return q;
    },
    [f, rawAction],
  );

  const load = useCallback(
    async () => {
      setError(null);
      try {
        const q = query({ limit: String(per), page: String(page) });
        const r = await api<{ events: AuditEvent[]; total: number; page: number; pages: number }>("GET", `/audit?${q}`);
        setEvents(r.events);
        setTotal(r.total);
        setPages(r.pages);
        if (r.page !== page) setPage(r.page);
      } catch (e) {
        setError(e instanceof ApiError && e.status === 403 ? "You do not have permission to view the audit log." : e instanceof ApiError ? e.message : "Could not load the audit log.");
      }
    },
    [query, page, per],
  );
  useEffect(() => {
    if (status !== "unlocked" || !ready) return;
    // Keep the address in step with the filters, so the view can be shared or bookmarked.
    const shown = new URLSearchParams({
      ...(f.actor ? { actor: f.actor } : {}),
      ...(f.category ? { category: f.category } : rawAction ? { action: rawAction } : {}),
      ...(f.outcome ? { outcome: f.outcome } : {}),
      ...(f.from ? { from: f.from } : {}),
      ...(f.to ? { to: f.to } : {}),
      ...(f.resource ? { resource: f.resource } : {}),
      ...(f.order === "asc" ? { order: "asc" } : {}),
      ...(page > 1 ? { page: String(page) } : {}),
      ...(per !== 50 ? { per: String(per) } : {}),
    }).toString();
    window.history.replaceState(null, "", shown ? `/audit?${shown}` : "/audit");
    void load();
  }, [status, ready, load, f, rawAction, page, per]);

  async function verify() {
    const r = await api<{ intact: boolean; brokenAt: string | null }>("GET", "/audit/verify");
    setIntegrity(r.intact ? { ok: true, text: "The audit chain is intact. No event was changed or removed." } : { ok: false, text: `The chain is broken at event ${r.brokenAt}. Records were altered or removed.` });
  }

  // Changing what is shown starts again at the first page.
  const set = useCallback((patch: Partial<Filters>) => {
    setF((x) => {
      const next = { ...x, ...patch };
      if (JSON.stringify(next) !== JSON.stringify(x)) setPage(1);
      return next;
    });
  }, []);
  useEffect(() => {
    const t = setTimeout(() => set({ actor: actorDraft }), 400);
    return () => clearTimeout(t);
  }, [actorDraft, set]);
  const filtered = JSON.stringify(f) !== JSON.stringify(NONE) || !!rawAction;
  if (status !== "unlocked") return null;
  const exportHref = withBase(`/api/v1/audit/export?${query()}`);

  return (
    <AppShell>
      <PageHeader title="Audit log" subtitle="A tamper-evident record of security-relevant actions." />
      <ErrorText error={error} />

      <section aria-label="Filters" className="surface space-y-3 p-4">
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-6">
          <label className="block space-y-1.5 xl:col-span-2">
            <span className="text-[13px] font-semibold">Who</span>
            <input list="audit-people" value={actorDraft} onChange={(e) => setActorDraft(e.target.value)} placeholder="Email, or system" className={inputClass} />
            <datalist id="audit-people">
              <option value="system" />
              {people.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </label>
          <label className="block space-y-1.5">
            <span className="text-[13px] font-semibold">What</span>
            <select
              value={f.category}
              onChange={(e) => {
                setRawAction("");
                set({ category: e.target.value });
              }}
              className={inputClass}
            >
              <option value="">{rawAction ? `Actions starting with ${rawAction}` : "All actions"}</option>
              {AUDIT_CATEGORIES.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1.5">
            <span className="text-[13px] font-semibold">Result</span>
            <select value={f.outcome} onChange={(e) => set({ outcome: e.target.value as Filters["outcome"] })} className={inputClass}>
              <option value="">Any result</option>
              <option value="success">Success</option>
              <option value="failure">Failure</option>
              <option value="denied">Denied</option>
            </select>
          </label>
          <label className="block space-y-1.5">
            <span className="text-[13px] font-semibold">From</span>
            <input type="date" value={f.from} max={f.to || undefined} onChange={(e) => set({ from: e.target.value })} className={inputClass} />
          </label>
          <label className="block space-y-1.5">
            <span className="text-[13px] font-semibold">To</span>
            <input type="date" value={f.to} min={f.from || undefined} onChange={(e) => set({ to: e.target.value })} className={inputClass} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" icon={ArrowDownUp} onClick={() => set({ order: f.order === "desc" ? "asc" : "desc" })} aria-label={`Sort: ${f.order === "desc" ? "newest first" : "oldest first"}. Change the order`}>
            {f.order === "desc" ? "Newest first" : "Oldest first"}
          </Button>
          {f.resource && (
            <span className="inline-flex h-10 items-center gap-2 rounded-xl bg-brand-soft px-3 text-sm font-semibold text-brand">
              About {events.find((e) => e.resource === f.resource)?.resourceLabel ?? f.resource}
              <button type="button" aria-label="Stop filtering by what it was about" onClick={() => set({ resource: "" })} className="rounded-md p-0.5 hover:bg-brand/15">
                <X className="h-4 w-4" aria-hidden />
              </button>
            </span>
          )}
          {filtered && (
            <Button
              variant="ghost"
              onClick={() => {
                setRawAction("");
                setActorDraft("");
                setF(NONE);
              }}
            >
              Clear filters
            </Button>
          )}
          <span className="ml-auto flex flex-wrap gap-2">
            <Button variant="soft" icon={ShieldCheck} onClick={verify}>
              Verify integrity
            </Button>
            <a
              className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-panel px-4 text-sm font-semibold shadow-card ring-1 ring-line/70 transition hover:text-brand hover:ring-brand/40"
              href={exportHref}
              title="Up to 5,000 events matching the filters"
            >
              <Download className="h-4 w-4" aria-hidden /> Download CSV
            </a>
          </span>
        </div>
      </section>

      {integrity && (integrity.ok ? <Notice tone="ok">{integrity.text}</Notice> : <ErrorText error={integrity.text} />)}

      <section aria-label="Events" className="surface overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[52rem] text-left text-sm">
            <thead className="text-xs text-muted">
              <tr className="border-b border-line bg-raised/60">
                <th scope="col" className="w-8 py-3 pl-3">
                  <span className="sr-only">Details</span>
                </th>
                <th scope="col" className="px-3 py-3 font-semibold">
                  <span className="inline-flex items-center gap-1.5">
                    Time <TimeZoneTag full />
                  </span>
                </th>
                <th scope="col" className="px-3 py-3 font-semibold">
                  Who
                </th>
                <th scope="col" className="px-3 py-3 font-semibold">
                  Action
                </th>
                <th scope="col" className="px-3 py-3 font-semibold">
                  About
                </th>
                <th scope="col" className="px-3 py-3 font-semibold">
                  Result
                </th>
                <th scope="col" className="px-5 py-3 font-semibold">
                  IP
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {events.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-5 py-8 text-center text-sm text-muted">
                    {filtered ? "No events match these filters." : "No events yet."}
                  </td>
                </tr>
              )}
              {events.map((e) => (
                <Fragment key={e.seq}>
                  <tr className="transition hover:bg-raised/60">
                    <td className="py-3 pl-3">
                      <button type="button" aria-expanded={open === e.seq} aria-label={`Details of event ${e.seq}`} onClick={() => setOpen(open === e.seq ? null : e.seq)} className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-line/60 hover:text-ink">
                        {open === e.seq ? <ChevronDown className="h-4 w-4" aria-hidden /> : <ChevronRight className="h-4 w-4" aria-hidden />}
                      </button>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-muted">{formatDateTime(e.at)}</td>
                    <td className="px-3 py-3">
                      <button type="button" onClick={() => setActorDraft(e.actor ?? "system")} title="Show only this person's events" className="flex items-center gap-2.5 text-left hover:text-brand">
                        <span aria-hidden className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-brand-soft text-xs font-bold text-brand">
                          {(e.actor ?? "?")[0]?.toUpperCase()}
                        </span>
                        <span className="truncate">{e.actor ?? "System"}</span>
                      </button>
                    </td>
                    <td className="px-3 py-3">
                      <span className="block">{describeAction(e.action)}</span>
                      <code className="font-mono text-[11px] text-muted">{e.action}</code>
                    </td>
                    <td className="px-3 py-3">
                      {e.resource ? (
                        <button type="button" onClick={() => set({ resource: e.resource! })} title="Show only events about this" className="max-w-[14rem] truncate text-left hover:text-brand">
                          {aboutText(e)}
                        </button>
                      ) : (
                        <span className="text-muted">–</span>
                      )}
                    </td>
                    <td className="px-3 py-3">
                      <span className="inline-flex items-center gap-2 rounded-full bg-raised px-2.5 py-1 text-xs font-semibold ring-1 ring-line">
                        <span aria-hidden className={clsx("h-2 w-2 rounded-full", RESULT[e.outcome]?.dot ?? "bg-line")} />
                        {RESULT[e.outcome]?.label ?? e.outcome}
                      </span>
                    </td>
                    <td className="px-5 py-3 font-mono text-xs text-muted">{e.ip ?? "-"}</td>
                  </tr>
                  {open === e.seq && (
                    <tr className="bg-raised/40">
                      <td />
                      <td colSpan={6} className="px-3 pb-3">
                        <AuditEventDetails e={e} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        <Pagination
          page={page}
          pages={pages}
          total={total}
          per={per}
          shown={events.length}
          onPage={(p) => {
            setPage(p);
            setOpen(null);
          }}
          onPer={(n) => {
            setPer(n);
            setPage(1);
          }}
        />
      </section>
    </AppShell>
  );
}
