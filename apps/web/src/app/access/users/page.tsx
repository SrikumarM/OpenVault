"use client";

import { clsx } from "clsx";
import {
  Ban,
  Check,
  Copy,
  KeyRound,
  Link2,
  LogOut,
  MailPlus,
  RotateCcw,
  Lock,
  LockOpen,
  MonitorX,
  Radio,
  ShieldCheck,
  ShieldOff,
  Trash2,
  UserCheck,
  UserPlus,
  Users as UsersIcon,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { useDialogs } from "@/components/dialogs";
import { MenuButton } from "@/components/menu-button";
import { Modal } from "@/components/modal";
import { SectionLayout } from "@/components/section-list";
import { Badge, Button, EmptyState, ErrorText, PageHeader, Spinner } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { AuthenticatorRow, OthersSecurityRows, PasskeysRow, SecretsRows, SessionsRow } from "@/components/account-security";
import { TemporaryPasswordDialog } from "@/components/temporary-password";
import { useCan } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { CANCELLED, useStepUp } from "@/lib/step-up";
import { AddUserDialog, type Added } from "./add-user";
import { PermissionsSection } from "./permissions";
import { ResetPasswordDialog } from "./reset-password";
import { SessionsDialog } from "./sessions-dialog";
import { formatDate, formatWith } from "@/lib/format";
import { withBase } from "@/lib/base-path";

type Status = "ACTIVE" | "PENDING_ACTIVATION" | "SUSPENDED";
interface User {
  userId: string;
  email: string;
  status: Status;
  owner: boolean;
  you: boolean;
  createdAt: string;
  roles: { id: string; name: string }[];
  mfa: { totp: boolean; backupCodesLeft: number; passkeys: number };
  sessions: number;
  lastSignInAt: string | null;
  /** When their most recently used session was last used, and from which address. */
  lastSeenAt: string | null;
  lastIp: string | null;
  /** Used the app in the last few minutes. */
  online: boolean;
  /** Seconds left of a sign-in lock after too many wrong passwords (Settings → Security), or 0. */
  signInLockedFor: number;
  vaults: number;
  escrowEnrolled: boolean;
  activationExpiresAt: string | null;
  /** Created with a temporary password and not signed in yet. */
  temporaryPassword: { expiresAt: string; mustChange: boolean } | null;
}
interface Invitation {
  id: string;
  email: string;
  expiresAt: string;
  createdAt: string;
  /** Given when they accept, if whoever chose them still can then. */
  roles: { id: string; name: string }[];
}

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");
const rel = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
function ago(iso: string | null): string {
  if (!iso) return "Never";
  const d = (new Date(iso).getTime() - Date.now()) / 1000;
  const a = Math.abs(d);
  if (a < 60) return "Just now";
  if (a < 3600) return rel.format(Math.round(d / 60), "minute");
  if (a < 86_400) return rel.format(Math.round(d / 3600), "hour");
  if (a < 30 * 86_400) return rel.format(Math.round(d / 86_400), "day");
  return formatDate(iso);
}
/** "Active now", or how long ago. */
const activeAgo = (iso: string | null) => (iso && Date.now() - new Date(iso).getTime() < 90_000 ? "Active now" : ago(iso));

/** The lists down the left of the page, each with how many are in it. */
type Filter = "all" | "online" | "active" | "pending" | "suspended";
const FILTERS: Record<Filter, { label: string; icon: typeof UsersIcon; test: (u: User) => boolean }> = {
  all: { label: "All", icon: UsersIcon, test: () => true },
  online: { label: "Online", icon: Radio, test: (u) => u.online },
  active: { label: "Active", icon: UserCheck, test: (u) => u.status === "ACTIVE" },
  pending: { label: "Not joined", icon: MailPlus, test: (u) => u.status === "PENDING_ACTIVATION" },
  suspended: { label: "Suspended", icon: Ban, test: (u) => u.status === "SUSPENDED" },
};

const dateFmt = (iso: string) => formatWith(iso, { year: "numeric", month: "short", day: "numeric" });

const STATUS: Record<Status, { label: string; dot: string }> = {
  ACTIVE: { label: "Active", dot: "bg-ok" },
  PENDING_ACTIVATION: { label: "Not joined yet", dot: "bg-[rgb(var(--brass))]" },
  SUSPENDED: { label: "Suspended", dot: "bg-danger" },
};

function StatusPill({ status }: { status: Status }) {
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap rounded-full bg-raised px-2.5 py-1 text-xs font-semibold ring-1 ring-line">
      <span aria-hidden className={clsx("h-2 w-2 rounded-full", STATUS[status].dot)} />
      {STATUS[status].label}
    </span>
  );
}

function TwoStep({ u }: { u: User }) {
  if (u.status === "PENDING_ACTIVATION") return <span className="text-muted">–</span>;
  return u.mfa.totp || u.mfa.passkeys ? (
    <span className="inline-flex items-center gap-1.5 text-ok">
      <ShieldCheck className="h-4 w-4" aria-hidden />
      <span className="text-ink">{[u.mfa.totp && "App", u.mfa.passkeys && `${u.mfa.passkeys} passkey${u.mfa.passkeys === 1 ? "" : "s"}`].filter(Boolean).join(", ")}</span>
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5 text-warn">
      <ShieldOff className="h-4 w-4" aria-hidden />
      <span>Not set up</span>
    </span>
  );
}

/** A link shown once (activation or invitation), with a copy button. */
function OneTimeLink({ email, token, kind, roles = [] }: { email: string; token: string; kind: "activation" | "invite"; roles?: string[] }) {
  const url = `${location.origin}${withBase("/register")}?token=${token}`;
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-2 rounded-xl bg-brand-soft/60 p-3 ring-1 ring-brand/20">
      <p className="text-sm">
        Send this {kind === "activation" ? "activation" : "invitation"} link to <strong>{email}</strong>. It is shown once and works once.
        {roles.length > 0 && ` They get the ${roles.join(" and ")} ${roles.length === 1 ? "role" : "roles"} on top of Member.`}
      </p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-lg bg-panel px-3 py-2 font-mono text-xs ring-1 ring-line">{url}</code>
        <Button
          size="sm"
          variant="ghost"
          icon={copied ? Check : Copy}
          onClick={async () => {
            await navigator.clipboard.writeText(url);
            setCopied(true);
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

/**
 * Administration → Users: everyone in the organization and what can be done for them without reading their data.
 * Every change asks for your password again and is audited; people are told about changes to their sign-in.
 */
export default function UsersPage() {
  const router = useRouter();
  const { status } = useSession();
  const { prompt, confirm, toast } = useDialogs();
  const { run } = useStepUp();
  const [users, setUsers] = useState<User[] | null>(null);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sessionsOf, setSessionsOf] = useState<User | null>(null);
  const [resetOf, setResetOf] = useState<User | null>(null);
  // A link can ask for a list (?show=online, from the dashboard's figures).
  useEffect(() => {
    const show = new URLSearchParams(window.location.search).get("show");
    if (show && show in FILTERS) setFilter(show as Filter);
  }, []);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [link, setLink] = useState<{ email: string; token: string; kind: "activation" | "invite"; roles?: string[] } | null>(null);

  const can = {
    invite: useCan("admin.users.action.invite"),
    mfa: useCan("admin.users.action.reset_mfa"),
    passkeys: useCan("admin.users.action.reset_passkeys"),
    sessions: useCan("admin.users.action.revoke_sessions"),
    unlock: useCan("admin.users.action.unlock_sign_in"),
    resetPassword: useCan("admin.users.action.reset_password"),
    suspend: useCan("admin.users.action.suspend"),
    remove: useCan("admin.users.action.remove"),
    roles: useCan("admin.roles.action.assign"),
    rulesRead: useCan("admin.users.action.rules_read"),
    rulesAdd: useCan("admin.users.action.rules_add"),
    rulesRemove: useCan("admin.users.action.rules_remove"),
  };

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  // Loads can overlap (the first load, the reload after an action): only the newest one may update the screen, or a
  // slow earlier answer would put back what an action just changed.
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const r = await api<{ users: User[]; invitations: Invitation[] }>("GET", "/admin/users");
      if (mine !== seq.current) return;
      setUsers(r.users);
      setInvitations(r.invitations);
    } catch (e) {
      if (mine === seq.current) setError(msg(e));
    }
  }, []);
  useEffect(() => {
    if (status === "unlocked") void load();
  }, [status, load]);
  // Who is online changes by the minute: keep that list fresh while it is shown.
  useEffect(() => {
    if (status !== "unlocked" || filter !== "online") return;
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [status, filter, load]);

  /**
   * Asks "are you sure?" (with the account password in the same dialog when it is due), runs the action and reloads.
   */
  const act = useCallback(
    async (o: { title: string; message?: ReactNode; confirmLabel: string; destructive?: boolean; run: () => Promise<unknown>; done: string }) => {
      setError(null);
      try {
        if ((await run(o.run, { confirm: true, title: o.title, message: o.message, confirmLabel: o.confirmLabel, destructive: o.destructive })) === CANCELLED) return false;
        toast(o.done);
        await load();
        return true;
      } catch (e) {
        setError(msg(e));
        return false;
      }
    },
    [run, toast, load],
  );

  const needle = q.trim().toLowerCase();
  const shown = useMemo(
    () =>
      (users ?? [])
        .filter((u) => !needle || u.email.toLowerCase().includes(needle) || u.roles.some((r) => r.name.toLowerCase().includes(needle)))
        .filter(FILTERS[filter].test),
    [users, needle, filter],
  );
  if (status !== "unlocked") return null;
  const selected = users?.find((u) => u.userId === open) ?? null;
  const online = filter === "online";
  const count = (s: Status) => (users ?? []).filter((u) => u.status === s).length;
  const noMfa = (users ?? []).filter((u) => u.status === "ACTIVE" && !u.mfa.totp && !u.mfa.passkeys).length;

  return (
    <AppShell>
      <PageHeader
        title="Users"
        subtitle="Everyone in your organization: their sign-in status, and what you can do for them. Their vaults stay unreadable to you."
        actions={
          can.invite && (
            <Button icon={UserPlus} onClick={() => setAdding(true)}>
              Add user
            </Button>
          )
        }
      />
      <ErrorText error={error} />
      {link && <OneTimeLink {...link} />}

      {users === null ? (
        <div className="grid place-items-center py-16">
          <Spinner />
        </div>
      ) : (
        <>
          <section aria-label="Summary" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {(
              [
                ["People", users.length, `${count("ACTIVE")} active`],
                ["Not joined yet", count("PENDING_ACTIVATION") + invitations.length, `${invitations.length} invitations open`],
                ["Suspended", count("SUSPENDED"), "Cannot sign in"],
                ["Without two-step", noMfa, noMfa ? "Asked to set it up at their next sign-in" : "Everyone has it"],
              ] as const
            ).map(([label, n, foot]) => (
              <div key={label} className="surface p-5">
                <p className="text-[13px] font-semibold text-muted">{label}</p>
                <p className="mt-1.5 text-[30px] font-extrabold leading-none tabular-nums">{n}</p>
                <p className="mt-2 text-xs text-muted">{foot}</p>
              </div>
            ))}
          </section>

          <SectionLayout
            label="Show"
            items={(Object.keys(FILTERS) as Filter[]).map((k) => ({ key: k, label: FILTERS[k].label, icon: FILTERS[k].icon, count: users.filter(FILTERS[k].test).length }))}
            value={filter}
            onChange={setFilter}
            search={{ value: q, onChange: setQ, placeholder: "Search by email or role" }}
          >
          {filter === "online" && (
            <p className="text-sm text-muted">People who used the app in the last few minutes, with where they were last seen from. The list refreshes every 30 seconds.</p>
          )}
          <section aria-label="Users" className="surface overflow-hidden">
            {shown.length === 0 ? (
              <div className="p-6">
                <EmptyState icon={filter === "online" ? Radio : UsersIcon} title={filter === "online" && !needle ? "Nobody is online" : "Nobody matches"}>
                  {filter === "online" && !needle ? "Nobody has used the app in the last few minutes." : "Try another search or list."}
                </EmptyState>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[52rem] text-left text-sm">
                  <thead className="text-xs text-muted">
                    <tr className="border-b border-line bg-raised/60">
                      <th scope="col" className="px-5 py-3 font-semibold">
                        User
                      </th>
                      <th scope="col" className="px-3 py-3 font-semibold">
                        Status
                      </th>
                      <th scope="col" className="px-3 py-3 font-semibold">
                        Roles
                      </th>
                      {online ? (
                        <>
                          <th scope="col" className="px-3 py-3 font-semibold">
                            Last active
                          </th>
                          <th scope="col" className="px-3 py-3 font-semibold">
                            Sessions
                          </th>
                          <th scope="col" className="px-3 py-3 font-semibold">
                            Address
                          </th>
                        </>
                      ) : (
                        <>
                          <th scope="col" className="px-3 py-3 font-semibold">
                            Two-step
                          </th>
                          <th scope="col" className="px-3 py-3 font-semibold">
                            Last sign-in
                          </th>
                        </>
                      )}
                      <th scope="col" className="px-5 py-3">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {shown.map((u) => (
                      <tr key={u.userId} className="cursor-pointer transition hover:bg-raised/60" onClick={() => setOpen(u.userId)}>
                        <td className="px-5 py-3">
                          <span className="flex min-w-0 items-center gap-3">
                            <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-brand-soft text-sm font-bold text-brand">
                              {u.email[0]?.toUpperCase()}
                            </span>
                            <span className="min-w-0">
                              <button type="button" onClick={() => setOpen(u.userId)} className="block truncate text-left font-semibold hover:text-brand" aria-label={`Open ${u.email}`}>
                                {u.email}
                              </button>
                              <span className="flex gap-1.5">
                                {u.owner && <Badge tone="brand">Owner</Badge>}
                                {u.you && <Badge tone="neutral">You</Badge>}
                              </span>
                            </span>
                          </span>
                        </td>
                        <td className="px-3 py-3">
                          <span className="flex flex-col items-start gap-1">
                            <StatusPill status={u.status} />
                            {u.signInLockedFor > 0 && (
                              <span title="Too many wrong passwords" className="inline-flex items-center gap-1 text-xs font-semibold text-danger">
                                <Lock className="h-3 w-3" aria-hidden /> Sign-in locked, {Math.ceil(u.signInLockedFor / 60)} min left
                              </span>
                            )}
                          </span>
                        </td>
                        <td className="px-3 py-3">
                          <span className="flex flex-wrap gap-1">
                            {u.owner ? <span className="text-muted">Everything</span> : u.roles.length ? u.roles.map((r) => <Badge key={r.id} tone="info">{r.name}</Badge>) : <span className="text-muted">Member</span>}
                          </span>
                        </td>
                        {online ? (
                          <>
                            <td className="whitespace-nowrap px-3 py-3">
                              <span className="inline-flex items-center gap-2">
                                <span aria-hidden className="h-2 w-2 rounded-full bg-ok" />
                                {activeAgo(u.lastSeenAt)}
                              </span>
                            </td>
                            <td className="px-3 py-3 tabular-nums">{u.sessions}</td>
                            <td className="px-3 py-3 font-mono text-xs text-muted">{u.lastIp ?? "–"}</td>
                          </>
                        ) : (
                          <>
                            <td className="px-3 py-3">
                              <TwoStep u={u} />
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 text-muted">{u.status === "PENDING_ACTIVATION" ? "–" : ago(u.lastSignInAt)}</td>
                          </>
                        )}
                        <td className="px-5 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                          <MenuButton
                            label={`Actions for ${u.email}`}
                            items={[
                              { label: "Details", icon: UsersIcon, onSelect: () => setOpen(u.userId) },
                              ...(u.you ? [{ label: "Your account", icon: KeyRound, onSelect: () => router.push("/account") }] : []),
                              ...(!u.you && can.unlock && u.signInLockedFor > 0 ? [{ label: "Unlock sign-in", icon: LockOpen, onSelect: () => void unlock(u) }] : []),
                              ...(!u.you && can.sessions && u.sessions ? [{ label: "End a session…", icon: MonitorX, onSelect: () => setSessionsOf(u) }] : []),
                              ...(!u.you && can.sessions && u.sessions ? [{ label: "Sign out everywhere", icon: LogOut, onSelect: () => void signOut(u) }] : []),
                              ...(!u.you && can.resetPassword && u.status !== "PENDING_ACTIVATION" ? [{ label: "Reset password…", icon: KeyRound, onSelect: () => setResetOf(u) }] : []),
                              ...(!u.you && can.mfa && u.mfa.totp ? [{ label: "Reset two-step verification", icon: RotateCcw, onSelect: () => void resetMfa(u) }] : []),
                              ...(!u.you && !u.owner && can.suspend ? [u.status === "SUSPENDED" ? { label: "Reactivate", icon: UserCheck, onSelect: () => void reactivate(u) } : { label: "Suspend", icon: Ban, danger: true, onSelect: () => void suspend(u) }] : []),
                            ]}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {invitations.length > 0 && (filter === "all" || filter === "pending") && (
            <section aria-label="Open invitations" className="surface overflow-hidden">
              <h2 className="border-b border-line px-5 py-3 text-[15px] font-bold">Open invitations</h2>
              <ul className="divide-y divide-line">
                {invitations.map((i) => (
                  <li key={i.id} className="flex flex-wrap items-center gap-3 px-5 py-3 text-sm">
                    <MailPlus className="h-4 w-4 text-muted" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-medium">{i.email}</span>
                    {i.roles.map((r) => (
                      <Badge key={r.id} tone="info">
                        {r.name}
                      </Badge>
                    ))}
                    <span className="text-xs text-muted">{new Date(i.expiresAt) < new Date() ? "Expired" : `Expires ${dateFmt(i.expiresAt)}`}</span>
                    {can.invite && (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={Link2}
                          onClick={async () => {
                            try {
                              const r = await api<{ inviteToken?: string }>("POST", `/admin/invitations/${i.id}/renew`);
                              if (r.inviteToken) setLink({ email: i.email, token: r.inviteToken, kind: "invite" });
                              else toast(`A new link was emailed to ${i.email}.`);
                              await load();
                            } catch (e) {
                              setError(msg(e));
                            }
                          }}
                        >
                          New link
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={Trash2}
                          aria-label={`Cancel the invitation of ${i.email}`}
                          onClick={async () => {
                            if (!(await confirm({ title: `Cancel the invitation of ${i.email}?`, message: "The link stops working.", confirmLabel: "Cancel invitation", destructive: true }))) return;
                            await api("DELETE", `/admin/invitations/${i.id}`).catch((e) => setError(msg(e)));
                            await load();
                          }}
                        >
                          Cancel
                        </Button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          </SectionLayout>
          {sessionsOf && <SessionsDialog person={sessionsOf} onClose={() => setSessionsOf(null)} onChanged={load} />}
          {resetOf && <ResetPasswordDialog person={resetOf} onClose={() => setResetOf(null)} />}
        </>
      )}

      {adding && (
        <AddUserDialog
          onClose={() => setAdding(false)}
          onDone={async (r?: Added) => {
            setAdding(false);
            // A temporary password was shown in the dialog itself; a link is shown here once, unless it was emailed.
            if (r?.token) setLink({ email: r.email, token: r.token, kind: r.kind, roles: r.roles });
            else if (r) toast(`The link was emailed to ${r.email}.`);
            await load();
          }}
        />
      )}
      {selected && (
        <UserPanel
          u={selected}
          can={can}
          onClose={() => setOpen(null)}
          actions={{ signOut, resetMfa, resetPasskeys, suspend, reactivate, remove, renewActivation }}
          onRolesChanged={load}
        />
      )}
    </AppShell>
  );

  function unlock(u: User) {
    return act({
      title: `Unlock sign-in for ${u.email}?`,
      message: "They can try their password again now, instead of waiting for the lock to end. The count of wrong passwords starts again.",
      confirmLabel: "Unlock",
      run: () => api("POST", `/admin/users/${u.userId}/unlock-sign-in`),
      done: `${u.email} can sign in again.`,
    });
  }

  function signOut(u: User) {
    return act({ title: `Sign ${u.email} out everywhere?`, message: "Every session ends now; they can sign in again.", confirmLabel: "Sign out everywhere", run: () => api("POST", `/admin/users/${u.userId}/sessions/revoke`), done: `${u.email} was signed out everywhere.` });
  }
  function resetMfa(u: User) {
    return act({
      title: `Reset two-step verification for ${u.email}?`,
      message: "Their authenticator app and backup codes stop working and they are signed out. At their next sign-in they set up a new authenticator. Use this when they lost their phone.",
      confirmLabel: "Reset two-step verification",
      destructive: true,
      run: () => api("POST", `/admin/users/${u.userId}/mfa/reset`),
      done: `Two-step verification of ${u.email} was reset.`,
    });
  }
  function resetPasskeys(u: User) {
    return act({
      title: `Remove every passkey of ${u.email}?`,
      message: "They sign in with their password (and authenticator app) from now on, and can register passkeys again in Your account.",
      confirmLabel: "Remove passkeys",
      destructive: true,
      run: () => api("POST", `/admin/users/${u.userId}/passkeys/reset`),
      done: `The passkeys of ${u.email} were removed.`,
    });
  }
  function suspend(u: User) {
    return act({
      title: `Suspend ${u.email}?`,
      message: "They are signed out at once and cannot sign in until reactivated. Their vaults and shares stay as they are.",
      confirmLabel: "Suspend",
      destructive: true,
      run: () => api("POST", `/admin/users/${u.userId}/suspend`),
      done: `${u.email} was suspended.`,
    });
  }
  function reactivate(u: User) {
    return act({ title: `Reactivate ${u.email}?`, message: "They can sign in again.", confirmLabel: "Reactivate", run: () => api("POST", `/admin/users/${u.userId}/reactivate`), done: `${u.email} can sign in again.` });
  }
  async function remove(u: User) {
    const typed = await prompt({
      title: `Remove ${u.email} for good?`,
      message: `Deletes their account and the ${u.vaults} ${u.vaults === 1 ? "vault" : "vaults"} they own, for everyone those were shared with. This cannot be undone. Type their email to confirm.`,
      label: "Email",
      confirmLabel: "Continue",
      destructive: true,
    });
    if (typed === null) return;
    if (typed.trim().toLowerCase() !== u.email.toLowerCase()) return setError("The email did not match; nothing was removed.");
    const ok = await act({ title: "Confirm removal", confirmLabel: "Remove user", destructive: true, run: () => api("DELETE", `/admin/users/${u.userId}`), done: `${u.email} was removed.` });
    if (ok) setOpen(null);
  }
  async function renewActivation(u: User) {
    try {
      const r = await api<{ activationToken?: string }>("POST", `/admin/users/${u.userId}/activation`);
      if (r.activationToken) setLink({ email: u.email, token: r.activationToken, kind: "activation" });
      else toast(`A new activation link was emailed to ${u.email}.`);
      setOpen(null);
      await load();
    } catch (e) {
      setError(msg(e));
    }
  }
}

/** Everything about one person, and every action on them, in a side panel. */
function UserPanel({
  u,
  can,
  onClose,
  actions,
  onRolesChanged,
}: {
  u: User;
  can: Record<"invite" | "mfa" | "passkeys" | "sessions" | "suspend" | "remove" | "roles" | "rulesRead" | "rulesAdd" | "rulesRemove" | "resetPassword", boolean>;
  onClose: () => void;
  actions: Record<"signOut" | "resetMfa" | "resetPasskeys" | "suspend" | "reactivate" | "remove" | "renewActivation", (u: User) => Promise<unknown> | void>;
  onRolesChanged: () => Promise<void>;
}) {
  const [resetting, setResetting] = useState(false);
  const [resettingPassword, setResettingPassword] = useState(false);

  const row = (label: string, value: ReactNode) => (
    <div className="flex items-center justify-between gap-3 py-2 text-sm">
      <dt className="text-muted">{label}</dt>
      <dd className="text-right font-medium">{value}</dd>
    </div>
  );
  const section = (title: string, children: ReactNode) => (
    <section className="space-y-3 border-t border-line pt-5">
      <h3 className="text-[15px] font-bold">{title}</h3>
      {children}
    </section>
  );
  const pending = u.status === "PENDING_ACTIVATION";
  const self = u.you;

  return (
    <Modal side title={u.email} description={u.owner ? "Owner of the organization" : u.you ? "This is you" : undefined} onClose={onClose}>
      <div className="space-y-5">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill status={u.status} />
          {u.owner && <Badge tone="brand">Owner</Badge>}
        </div>
        <dl className="divide-y divide-line rounded-xl bg-raised/60 px-4">
          {row("Joined", dateFmt(u.createdAt))}
          {row("Last sign-in", pending ? "Not joined yet" : ago(u.lastSignInAt))}
          {row("Signed in now", `${u.sessions} ${u.sessions === 1 ? "session" : "sessions"}`)}
          {row("Vaults they own", u.vaults)}
        </dl>

        {pending &&
          section(
            "Joining",
            <>
              <p className="text-sm text-muted">
                {u.temporaryPassword
                  ? `They have not signed in yet. Their temporary password works until ${dateFmt(u.temporaryPassword.expiresAt)}; ${u.temporaryPassword.mustChange ? "they choose their own password at first sign-in" : "they may keep it"}.`
                  : `They have not set their password yet${u.activationExpiresAt ? `; the link expires ${dateFmt(u.activationExpiresAt)}` : ""}.`}
              </p>
              {can.invite && (
                <div className="flex flex-wrap gap-2">
                  <Button variant="ghost" icon={KeyRound} onClick={() => setResetting(true)}>
                    {u.temporaryPassword ? "New temporary password" : "Set a temporary password"}
                  </Button>
                  <Button variant="ghost" icon={Link2} onClick={() => void actions.renewActivation(u)}>
                    {u.temporaryPassword ? "Send a link instead" : "New activation link"}
                  </Button>
                </div>
              )}
              {resetting && (
                <TemporaryPasswordDialog
                  userId={u.userId}
                  email={u.email}
                  onClose={() => setResetting(false)}
                  onDone={() => {
                    setResetting(false);
                    void onRolesChanged();
                  }}
                />
              )}
            </>,
          )}

        {!pending &&
          self &&
          section(
            "Your sign-in",
            <>
              <p className="text-xs text-muted">Only you can register passkeys or set up the app, on your own devices. Administrators can only reset or remove them.</p>
              <ul className="space-y-3">
                <PasskeysRow onChanged={onRolesChanged} />
                <AuthenticatorRow onChanged={onRolesChanged} />
                <SessionsRow onChanged={onRolesChanged} />
                <SecretsRows />
              </ul>
              <Link href="/account" className="inline-flex items-center gap-1.5 text-sm font-semibold text-brand hover:underline">
                Recovery and your activity are in Your account
              </Link>
            </>,
          )}

        {!pending &&
          !self &&
          section(
            "Their sign-in",
            <>
              <p className="text-xs text-muted">You can reset or remove these. Only they can register a passkey or set up an app, on their own devices.</p>
              <ul className="space-y-3">
                <OthersSecurityRows u={u} can={can} onResetMfa={() => void actions.resetMfa(u)} onResetPasskeys={() => void actions.resetPasskeys(u)} onSignOut={() => void actions.signOut(u)} />
              </ul>
            </>,
          )}

        {!pending &&
          !self &&
          section(
            "Password",
            <div className="space-y-2 text-sm">
              <p className="flex gap-2 text-muted">
                <KeyRound className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <span>
                  Nobody can reset another person&apos;s password: it never reaches the server, and it is what unlocks their data. If they forgot it, they use their own
                  Recovery Key on the &ldquo;Forgot your password&rdquo; page.
                </span>
              </p>
              {u.escrowEnrolled ? (
                <p>They joined recovery escrow, so their password can be reset here with the organization&apos;s Escrow Key: they get a new Recovery Key and keep their data.</p>
              ) : (
                <p className="text-muted">They have not joined recovery escrow, so a lost Recovery Key cannot be replaced.</p>
              )}
              {can.resetPassword && (
                <Button size="sm" variant="ghost" icon={KeyRound} onClick={() => setResettingPassword(true)}>
                  Reset password
                </Button>
              )}
              {resettingPassword && <ResetPasswordDialog person={u} onClose={() => setResettingPassword(false)} />}
            </div>,
          )}

        <PermissionsSection u={u} can={can} onChanged={onRolesChanged} />

        {!self &&
          !u.owner &&
          (can.suspend || can.remove) &&
          section(
            "Account",
            <div className="flex flex-wrap gap-2">
              {can.suspend &&
                (u.status === "SUSPENDED" ? (
                  <Button variant="ghost" icon={UserCheck} onClick={() => void actions.reactivate(u)}>
                    Reactivate
                  </Button>
                ) : (
                  <Button variant="ghost" icon={Ban} onClick={() => void actions.suspend(u)}>
                    Suspend
                  </Button>
                ))}
              {can.remove && (
                <Button variant="danger" icon={Trash2} disabled={u.status === "ACTIVE"} title={u.status === "ACTIVE" ? "Suspend them first" : undefined} onClick={() => void actions.remove(u)}>
                  Remove user
                </Button>
              )}
              {can.remove && u.status === "ACTIVE" && <p className="w-full text-xs text-muted">Suspend first to remove: that signs them out and stops sign-ins at once.</p>}
            </div>,
          )}
      </div>
    </Modal>
  );
}
