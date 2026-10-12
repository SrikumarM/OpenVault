"use client";

import { EntityIcon } from "@/components/entity-icon";
import type { TemplateDef } from "@pm/crypto";
import { Check, Copy, Eye, EyeOff, FileText, FolderOpen, History, KeyRound, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Badge, TabStrip, copySecret } from "@/components/ui";
import { expiryState, folderPath, isSecret, type FolderRow, type ItemRow } from "@/lib/items";

interface FieldView {
  id: string;
  label: string;
  value: string;
  secret: boolean;
  multiline?: boolean;
}

/** What the right-hand pane lists for an item: template fields, or the classic login columns when there is no template. */
function fieldsOf(row: ItemRow, tpl: TemplateDef | null): FieldView[] {
  const d = row.data;
  const out: FieldView[] = tpl
    ? tpl.fields.map((f) => ({ id: f.id, label: f.label, value: f.kind === "checkbox" ? (d.values?.[f.id] ? "Yes" : "") : (d.values?.[f.id] ?? ""), secret: isSecret(f), multiline: f.kind === "textarea" }))
    : [
        { id: "username", label: "Username", value: d.username, secret: false },
        { id: "password", label: "Password", value: d.password, secret: true },
        { id: "url", label: "Website", value: d.url, secret: false },
      ];
  if (d.notes) out.push({ id: "notes", label: "Notes", value: d.notes, secret: false, multiline: true });
  return out.filter((f) => f.value);
}

/**
 * Read-only side pane for the selected item. Secrets stay hidden until asked for (and are hidden again when another item
 * is picked). It has no edit or delete buttons on purpose: those live on the list row, next to the permission checks.
 */
export function ItemDetail({
  row,
  template,
  folders,
  canReveal,
  canCopy,
  onClose,
  history,
}: {
  row: ItemRow | null;
  template: TemplateDef | null;
  folders: Map<string, FolderRow>;
  canReveal: boolean;
  canCopy: boolean;
  onClose?: () => void;
  /** The History tab's content; no tab when null (the person may not see history). */
  history?: ReactNode;
}) {
  const [tab, setTab] = useState<"details" | "history">("details");
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    setShown({});
    setCopied(null);
    setTab("details");
  }, [row?.id]);

  if (!row) {
    return (
      <div className="grid h-full place-items-center p-6 text-center text-sm text-muted">
        <div className="space-y-2">
          <KeyRound className="mx-auto h-7 w-7 opacity-40" aria-hidden />
          <p>Select an item to see its details.</p>
        </div>
      </div>
    );
  }

  const exp = expiryState(row.data.expiresAt);
  const fields = fieldsOf(row, template);
  const where = row.folderId ? folderPath(folders, row.folderId) : "";

  return (
    <div className="space-y-4 p-4" aria-label={`Details of ${row.data.title}`} role="region">
      <div className="flex items-start gap-3">
        <EntityIcon icon={row.data.icon} name={row.data.title} size="lg" />
        <div className="min-w-0 flex-1">
          <h3 className="break-words text-base font-semibold leading-tight tracking-tight">{row.data.title}</h3>
          <p className="mt-0.5 text-xs text-muted">
            {template ? template.name : "Login"} · version {row.revision}
          </p>
        </div>
        {onClose && (
          <button type="button" aria-label="Close details" onClick={onClose} className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-brand-soft hover:text-brand">
            <X className="h-4 w-4" aria-hidden />
          </button>
        )}
      </div>

      {(exp || (row.data.tags ?? []).length > 0 || where) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {where && (
            <Badge tone="neutral">
              <FolderOpen className="h-3 w-3" aria-hidden /> {where}
            </Badge>
          )}
          {exp && <Badge tone={exp === "expired" ? "danger" : "warn"}>{exp === "expired" ? "Expired" : `Expires ${row.data.expiresAt}`}</Badge>}
          {(row.data.tags ?? []).map((t) => (
            <Badge key={t} tone="brand">
              {t}
            </Badge>
          ))}
        </div>
      )}

      {history && (
        <TabStrip
          label="Item views"
          tabs={[
            ["details", "Details", FileText],
            ["history", "History", History],
          ] as const}
          value={tab}
          onChange={setTab}
        />
      )}

      {tab === "history" && history ? (
        history
      ) : fields.length === 0 ? (
        <p className="text-sm text-muted">Nothing filled in yet.</p>
      ) : (
        <dl className="space-y-2">
          {fields.map((f) => {
            const hidden = f.secret && !shown[f.id];
            return (
              <div key={f.id} className="group/f flex items-start justify-between gap-2 rounded-xl border border-line bg-raised/40 px-3 py-2.5 transition hover:border-brand/30 hover:bg-panel">
                <div className="min-w-0 flex-1">
                  <dt className="text-[11px] font-semibold text-muted">{f.label}</dt>
                  <dd className={`mt-0.5 text-sm ${f.multiline ? "whitespace-pre-wrap break-words" : "break-all"} ${f.secret ? "font-mono" : ""}`}>{hidden ? "••••••••••••" : f.value}</dd>
                </div>
                <div className="flex shrink-0 gap-0.5">
                  {f.secret && canReveal && (
                    <button
                      type="button"
                      aria-label={`${shown[f.id] ? "Conceal" : "Reveal"} ${f.label}`}
                      aria-pressed={!!shown[f.id]}
                      onClick={() => setShown((s) => ({ ...s, [f.id]: !s[f.id] }))}
                      className="grid h-7 w-7 place-items-center rounded-md text-muted hover:bg-brand-soft hover:text-brand"
                    >
                      {shown[f.id] ? <EyeOff className="h-3.5 w-3.5" aria-hidden /> : <Eye className="h-3.5 w-3.5" aria-hidden />}
                    </button>
                  )}
                  {canCopy && (!f.secret || canReveal) && (
                    <button
                      type="button"
                      aria-label={`Copy ${f.label} from the details`}
                      onClick={() => {
                        void (f.secret ? copySecret(f.value) : navigator.clipboard.writeText(f.value));
                        setCopied(f.id);
                        setTimeout(() => setCopied((c) => (c === f.id ? null : c)), 2000);
                      }}
                      className="grid h-7 w-7 place-items-center rounded-md text-muted hover:bg-brand-soft hover:text-brand"
                    >
                      {copied === f.id ? <Check className="h-3.5 w-3.5 text-ok" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </dl>
      )}
    </div>
  );
}
