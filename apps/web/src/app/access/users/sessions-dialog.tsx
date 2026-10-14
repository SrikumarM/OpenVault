"use client";

import { LogOut, Monitor, Smartphone } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useDialogs } from "@/components/dialogs";
import { Modal } from "@/components/modal";
import { Badge, Button, ErrorText } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { When } from "@/components/time-zone";

interface SessionRow {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  ip: string | null;
  userAgent: string | null;
  online: boolean;
}

/** "Chrome on Windows" from a user agent, roughly; the full string is in the title. */
function device(ua: string | null): { text: string; phone: boolean } {
  if (!ua) return { text: "Unknown device", phone: false };
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "A browser";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return { text: os ? `${browser} on ${os}` : browser, phone: /Android|iPhone|iPad|Mobile/.test(ua) };
}

/** Someone's open sessions, each of which an administrator can end (that browser is signed out at once). */
export function SessionsDialog({ person, onClose, onChanged }: { person: { userId: string; email: string }; onClose: () => void; onChanged: () => Promise<void> }) {
  const { confirm, toast } = useDialogs();
  const [rows, setRows] = useState<SessionRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setRows((await api<{ sessions: SessionRow[] }>("GET", `/admin/users/${person.userId}/sessions`)).sessions);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load their sessions");
    }
  }, [person.userId]);
  useEffect(() => {
    void load();
  }, [load]);

  async function end(s: SessionRow) {
    const d = device(s.userAgent);
    if (!(await confirm({ title: `End this session of ${person.email}?`, message: `${d.text}${s.ip ? `, from ${s.ip}` : ""}. That browser is signed out at once; they can sign in again.`, confirmLabel: "End session", destructive: true }))) return;
    try {
      await api("POST", `/admin/users/${person.userId}/sessions/${s.id}/revoke`);
      toast("Ended the session.");
      await load();
      await onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not end the session");
    }
  }

  return (
    <Modal title={`Sessions of ${person.email}`} description="Each browser they are signed in on. Ending one signs that browser out at once." onClose={onClose}>
      <ErrorText error={error} />
      {rows === null ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted">They are not signed in anywhere.</p>
      ) : (
        <ul aria-label="Sessions" className="divide-y divide-line rounded-xl ring-1 ring-line">
          {rows.map((s) => {
            const d = device(s.userAgent);
            const Icon = d.phone ? Smartphone : Monitor;
            return (
              <li key={s.id} aria-label={d.text} className="flex flex-wrap items-center gap-3 px-3 py-2.5 text-sm">
                <Icon className="h-5 w-5 shrink-0 text-muted" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2 font-semibold" title={s.userAgent ?? undefined}>
                    {d.text} {s.online && <Badge tone="ok">Active now</Badge>}
                  </p>
                  <p className="text-xs text-muted">
                    {s.ip ? <span className="font-mono">{s.ip}</span> : "Unknown address"} · signed in {formatDateTime(s.createdAt)} · last used <When at={s.lastSeenAt} />
                  </p>
                </div>
                <Button size="sm" variant="danger" icon={LogOut} onClick={() => void end(s)} aria-label={`End the session on ${d.text}`}>
                  End
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </Modal>
  );
}
