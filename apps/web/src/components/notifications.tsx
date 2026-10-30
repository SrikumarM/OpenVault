"use client";

import { Bell, BellRing } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { When } from "./time-zone";

interface Note {
  id: string;
  kind: string;
  createdAt: string;
  read: boolean;
}

const TEXT: Record<string, string> = {
  "share.received": "A vault was shared with you",
  "share.removed": "Your access to a vault was removed",
  "share.scope_received": "A folder or item was shared with you",
  "security.password_changed": "Your account password was changed",
  "security.passphrase_changed": "Your vault passphrase was changed",
  "security.recovered": "Your account was recovered with the Recovery Key",
  "security.mfa_enabled": "Two-step verification was turned on",
  "security.mfa_disabled": "Two-step verification was turned off",
  "security.passkey_added": "A passkey was registered",
  "security.passkey_removed": "A passkey was removed",
  "security.mfa_reset_by_admin": "An administrator reset your two-step verification; set it up again at your next sign-in",
  "security.passkeys_reset_by_admin": "An administrator removed your passkeys",
  "escrow.enabled": "Recovery escrow was turned on for your organization (you choose whether to join)",
  "escrow.disabled": "Recovery escrow was turned off and all copies deleted",
  "escrow.enrolled": "You joined recovery escrow",
  "escrow.withdrawn": "You left recovery escrow",
  "escrow.recovery_issued": "An administrator issued a new Recovery Key for your account",
  "backup.failed": "A database backup failed. See Administration → Backups → History.",
};

/** In-app notifications. They never carry secrets or item names. */
export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [notes, setNotes] = useState<Note[]>([]);
  const box = useRef<HTMLDivElement>(null);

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

  // Close on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  async function readAll() {
    await api("POST", "/notifications/read-all");
    await load();
  }

  const Icon = unread > 0 ? BellRing : Bell;
  return (
    <div className="relative" ref={box}>
      <button
        type="button"
        aria-label={`Notifications, ${unread} unread`}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="relative grid h-9 w-9 place-items-center rounded-lg border border-line bg-panel text-muted shadow-sm transition hover:border-brand/40 hover:bg-brand-soft hover:text-brand"
      >
        <Icon className="h-4 w-4" aria-hidden />
        {unread > 0 && (
          <span aria-hidden className="absolute -right-1.5 -top-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-danger px-1 text-[10px] font-bold text-white">
            {unread}
          </span>
        )}
      </button>
      {open && (
        <div role="dialog" aria-label="Notifications" className="absolute right-0 z-30 mt-2 w-80 max-w-[calc(100vw-2rem)] animate-pop-in rounded-2xl bg-panel ring-1 ring-line/80 p-2 text-sm shadow-lift">
          <div className="max-h-80 space-y-1 overflow-auto">
            {notes.length === 0 && <p className="px-2 py-6 text-center text-muted">Nothing new.</p>}
            {notes.map((n) => (
              <p key={n.id} className={`rounded-lg px-2.5 py-2 ${n.read ? "text-muted" : "bg-brand-soft font-medium"}`}>
                {TEXT[n.kind] ?? n.kind}
                <span className="block text-xs font-normal text-muted">
                  <When at={n.createdAt} />
                </span>
              </p>
            ))}
          </div>
          {unread > 0 && (
            <button type="button" onClick={() => readAll()} className="mt-1 w-full rounded-lg px-2.5 py-2 text-left font-medium text-brand hover:bg-brand-soft">
              Mark all as read
            </button>
          )}
        </div>
      )}
    </div>
  );
}
