"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";

interface Note {
  id: string;
  kind: string;
  createdAt: string;
  read: boolean;
}

const TEXT: Record<string, string> = {
  "share.received": "A vault was shared with you",
  "share.removed": "Your access to a vault was removed",
  "security.password_changed": "Your master password was changed",
  "security.recovered": "Your account was recovered with the Recovery Key",
  "security.mfa_enabled": "Two-step verification was turned on",
  "security.mfa_disabled": "Two-step verification was turned off",
  "security.passkey_added": "A passkey was added",
  "security.passkey_removed": "A passkey was removed",
  "escrow.enabled": "Recovery escrow was turned on for your organization (you choose whether to join)",
  "escrow.disabled": "Recovery escrow was turned off and all copies deleted",
  "escrow.enrolled": "You joined recovery escrow",
  "escrow.withdrawn": "You left recovery escrow",
  "escrow.recovery_issued": "An administrator issued a new Recovery Key for your account",
};

/** In-app notifications. They never carry secrets or item names. */
export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [notes, setNotes] = useState<Note[]>([]);

  const load = useCallback(async () => {
    const r = await api<{ unread: number; notifications: Note[] }>("GET", "/notifications");
    setUnread(r.unread);
    setNotes(r.notifications);
  }, []);
  useEffect(() => {
    load().catch(() => undefined);
    const t = setInterval(() => load().catch(() => undefined), 60_000);
    return () => clearInterval(t);
  }, [load]);

  async function readAll() {
    await api("POST", "/notifications/read-all");
    await load();
  }

  return (
    <div className="relative">
      <button type="button" aria-label={`Notifications, ${unread} unread`} aria-expanded={open} onClick={() => setOpen(!open)} className="rounded-md px-2 py-1 underline">
        Notifications{unread > 0 ? ` (${unread})` : ""}
      </button>
      {open && (
        <div role="dialog" aria-label="Notifications" className="absolute right-0 z-10 mt-1 w-72 space-y-1 rounded-lg border border-line bg-panel p-3 text-sm shadow-lg">
          {notes.length === 0 && <p className="text-muted">Nothing new.</p>}
          {notes.map((n) => (
            <p key={n.id} className={n.read ? "text-muted" : "font-medium"}>
              {TEXT[n.kind] ?? n.kind}
              <span className="block text-xs text-muted">{new Date(n.createdAt).toLocaleString()}</span>
            </p>
          ))}
          {unread > 0 && (
            <button type="button" onClick={() => readAll()} className="underline">
              Mark all as read
            </button>
          )}
        </div>
      )}
    </div>
  );
}
