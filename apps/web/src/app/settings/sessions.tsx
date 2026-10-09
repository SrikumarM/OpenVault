"use client";

import { deriveLoginAuthKey, type LoginKeys } from "@pm/crypto";
import { Laptop, LogOut, MonitorSmartphone, Smartphone } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Badge, Button, Card, ErrorText, Field, Notice } from "@/components/ui";
import { api, ApiError } from "@/lib/api";

interface SessionRow {
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

async function stepUp(password: string): Promise<void> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  await api("POST", "/auth/step-up", { authKey: await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams) });
}

/** "Chrome on Windows" from a user-agent string. It is a label for recognising a device, not a security check. */
export function describeAgent(ua: string | null): { text: string; mobile: boolean } {
  if (!ua) return { text: "Unknown device", mobile: false };
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "A browser";
  const os = /Windows/.test(ua) ? "Windows" : /iPhone|iPad|iOS/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS|Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return { text: os ? `${browser} on ${os}` : browser, mobile: /iPhone|iPad|Android|Mobile/.test(ua) };
}

const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} minutes ago`;
  if (s < 86400) return `${Math.round(s / 3600)} hours ago`;
  return `${Math.round(s / 86400)} days ago`;
};

/** Every place you are signed in. Anything you do not recognise can be ended here. */
export function SessionsCard() {
  const [rows, setRows] = useState<SessionRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows((await api<{ sessions: SessionRow[] }>("GET", "/auth/sessions")).sessions);
    } catch {
      setError("Could not load your sessions");
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function end(s: SessionRow) {
    setError(null);
    setNotice(null);
    try {
      await api("DELETE", `/auth/sessions/${s.id}`);
      setNotice(`Ended the session on ${describeAgent(s.userAgent).text}.`);
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not end that session");
    }
  }

  async function endOthers(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    setNotice(null);
    try {
      await stepUp(String(f.get("password")));
      const r = await api<{ revoked: number }>("POST", "/auth/sessions/revoke-others");
      setNotice(r.revoked === 0 ? "There were no other sessions." : `Ended ${r.revoked} other ${r.revoked === 1 ? "session" : "sessions"}.`);
      (e.target as HTMLFormElement).reset();
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not end the other sessions");
    }
  }

  const others = (rows ?? []).filter((r) => !r.current).length;
  return (
    <Card title="Devices and sessions" icon={MonitorSmartphone}>
      <ErrorText error={error} />
      {notice && <Notice tone="ok" className="mb-3">{notice}</Notice>}
      {rows === null ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : (
        <ul className="divide-y divide-line">
          {rows.map((s) => {
            const d = describeAgent(s.userAgent);
            const Icon = d.mobile ? Smartphone : Laptop;
            return (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-brand-soft text-brand">
                    <Icon className="h-5 w-5" aria-hidden />
                  </span>
                  <div className="min-w-0 text-sm">
                    <p className="flex items-center gap-2 font-medium">
                      {d.text}
                      {s.current && <Badge tone="ok">this device</Badge>}
                    </p>
                    <p className="truncate text-muted">
                      {s.ip ?? "unknown address"} · active {ago(s.lastSeenAt)} · signed in {new Date(s.createdAt).toLocaleString()}
                    </p>
                  </div>
                </div>
                {!s.current && (
                  <Button variant="danger" size="sm" icon={LogOut} onClick={() => void end(s)}>
                    End session
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {others > 0 && (
        <form onSubmit={endOthers} className="mt-4 space-y-3 border-t border-line pt-4">
          <p className="text-sm text-muted">Lost a device, or signed in somewhere you should not have? End every other session at once.</p>
          <Field name="password" type="password" label="Confirm with account password to end other sessions" required autoComplete="current-password" />
          <Button type="submit" variant="danger">
            End all other sessions
          </Button>
        </form>
      )}
    </Card>
  );
}
