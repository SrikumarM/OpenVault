"use client";

import { clsx } from "clsx";
import { Check, Copy, Link2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import { When } from "@/components/time-zone";
import { AUDIT_CATEGORIES, describeAction } from "@/lib/audit-actions";

export interface AuditEventFull {
  seq: string;
  at: string;
  actor: string | null;
  actorId?: string | null;
  action: string;
  resource: string | null;
  resourceLabel: string | null;
  outcome: "success" | "failure" | "denied";
  ip: string | null;
  detail: unknown;
  hash?: string;
  prevHash?: string;
}

const OUTCOME: Record<string, { label: string; dot: string; means: string }> = {
  success: { label: "Success", dot: "bg-ok", means: "It was done." },
  failure: { label: "Failure", dot: "bg-danger", means: "It was tried and did not work (a wrong password, say)." },
  denied: { label: "Denied", dot: "bg-[rgb(var(--brass))]", means: "It was refused: no permission, a lock, or a limit." },
};

/** Field names in event details, in words. Anything not listed is shown as it is. */
const KEY_LABELS: Record<string, string> = {
  userAgent: "Browser and device",
  reason: "Reason",
  method: "Method",
  email: "Email",
  vaultId: "Vault",
  itemId: "Item",
  folderId: "Folder",
  roleId: "Role",
  permission: "Permission",
  effect: "Effect",
  key: "Setting",
  old: "Before",
  new: "After",
  count: "Count",
  trustedBrowser: "Trusted browser",
  passkey: "Passkey",
  mfa: "Two-step verification",
  retryAfter: "Try again after (s)",
};

const ago = (iso: string) => {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};

const show = (v: unknown): string => (v === null || v === undefined ? "–" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v));

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
      className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-muted hover:bg-brand-soft hover:text-brand"
    >
      {done ? <Check className="h-3.5 w-3.5 text-ok" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
    </button>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 py-2 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-3">
      <dt className="text-xs font-semibold text-muted">{label}</dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </div>
  );
}

const Mono = ({ children, className }: { children: ReactNode; className?: string }) => <code className={clsx("break-all font-mono text-xs", className)}>{children}</code>;

/**
 * Everything the log knows about one event (ADR-016): when (in the organization's time zone and in UTC), what and its
 * category, who (email and id), about what, from where (address, browser), the details in words with the raw JSON
 * under them, and the event's place in the tamper-evident chain.
 */
export function AuditEventDetails({ e }: { e: AuditEventFull }) {
  const category = AUDIT_CATEGORIES.find((c) => c.prefixes.some((p) => e.action.startsWith(p)));
  const outcome = OUTCOME[e.outcome];
  const detail = e.detail && typeof e.detail === "object" && !Array.isArray(e.detail) ? (e.detail as Record<string, unknown>) : null;
  const agent = detail && typeof detail.userAgent === "string" ? detail.userAgent : null;
  const fields = detail ? Object.entries(detail).filter(([k]) => k !== "userAgent") : [];
  const json = JSON.stringify(e, null, 2);

  return (
    <div className="space-y-3 rounded-xl bg-panel p-4 ring-1 ring-line" role="region" aria-label={`Event ${e.seq} in full`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold">
          Event #{e.seq} <span className="font-normal text-muted">· {describeAction(e.action)}</span>
        </p>
        <button
          type="button"
          onClick={() => void navigator.clipboard.writeText(json)}
          className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-semibold text-muted ring-1 ring-line hover:bg-brand-soft hover:text-brand"
        >
          <Copy className="h-3.5 w-3.5" aria-hidden /> Copy as JSON
        </button>
      </div>

      <div className="grid gap-x-8 lg:grid-cols-2">
        <dl className="divide-y divide-line">
          <Row label="When">
            <When at={e.at} />
            <span className="mt-0.5 block text-xs text-muted">
              {ago(e.at)} · UTC <Mono>{e.at}</Mono>
            </span>
          </Row>
          <Row label="What">
            {describeAction(e.action)}
            <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
              <Mono>{e.action}</Mono>
              {category && <span>· {category.label}</span>}
            </span>
          </Row>
          <Row label="Result">
            <span className="inline-flex items-center gap-2">
              <span aria-hidden className={clsx("h-2 w-2 rounded-full", outcome?.dot ?? "bg-line")} />
              {outcome?.label ?? e.outcome}
            </span>
            {outcome && <span className="mt-0.5 block text-xs text-muted">{outcome.means}</span>}
          </Row>
          <Row label="Who">
            {e.actor ?? "System (no person: a scheduled job or the server itself)"}
            {e.actorId && (
              <span className="mt-0.5 flex items-center gap-1 text-xs text-muted">
                User id <Mono>{e.actorId}</Mono> <CopyButton text={e.actorId} label="Copy the user id" />
              </span>
            )}
          </Row>
        </dl>
        <dl className="divide-y divide-line">
          <Row label="About">
            {e.resource ? (
              <>
                {e.resourceLabel ?? e.resource.split(":")[0]}
                <span className="mt-0.5 flex items-center gap-1 text-xs text-muted">
                  <Mono>{e.resource}</Mono> <CopyButton text={e.resource} label="Copy the resource" />
                </span>
              </>
            ) : (
              <span className="text-muted">Nothing in particular</span>
            )}
          </Row>
          <Row label="From">
            {e.ip ? <Mono className="text-sm">{e.ip}</Mono> : <span className="text-muted">No address recorded</span>}
            {agent && <span className="mt-0.5 block break-words text-xs text-muted">{agent}</span>}
          </Row>
          <Row label="Chain">
            {e.hash ? (
              <span className="block space-y-0.5 text-xs text-muted">
                <span className="flex items-center gap-1">
                  <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden /> This event <Mono className="truncate" >{e.hash}</Mono>
                </span>
                <span className="flex items-center gap-1 pl-[18px]">
                  after <Mono className="truncate">{e.prevHash}</Mono>
                </span>
                <span className="block">Each event seals the one before it, so a changed or removed event shows up in “Check integrity”.</span>
              </span>
            ) : (
              <span className="text-muted">–</span>
            )}
          </Row>
        </dl>
      </div>

      <div>
        <p className="mb-1.5 text-xs font-semibold text-muted">Details</p>
        {fields.length > 0 ? (
          <dl className="divide-y divide-line rounded-lg ring-1 ring-line">
            {fields.map(([k, v]) => (
              <div key={k} className="grid gap-1 px-3 py-1.5 sm:grid-cols-[12rem_minmax(0,1fr)] sm:gap-3">
                <dt className="text-xs text-muted">
                  {KEY_LABELS[k] ?? k} {KEY_LABELS[k] && <Mono className="text-[10.5px] opacity-70">{k}</Mono>}
                </dt>
                <dd className="min-w-0 break-words text-xs">{typeof v === "object" && v !== null ? <Mono>{JSON.stringify(v)}</Mono> : show(v)}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="text-xs text-muted">{e.detail === null || e.detail === undefined ? "This event has no extra details." : <Mono>{show(e.detail)}</Mono>}</p>
        )}
        <details className="mt-2">
          <summary className="cursor-pointer text-xs font-semibold text-muted hover:text-ink">Raw JSON of the whole event</summary>
          <pre className="mt-1.5 max-h-80 overflow-auto rounded-lg bg-raised p-3 font-mono text-xs ring-1 ring-line">{json}</pre>
        </details>
      </div>
    </div>
  );
}
