"use client";

import { fingerprint, fromB64u, newAccountPassword, PASSKEY_SIGNIN_SALT, rewrapForNewPassphrase, sealAccountKeyToEscrow, unlockAccount, wrapAccountKeyForPasskey, type LoginKeys } from "@pm/crypto";
import { passwordProblem } from "@pm/validation";
import { startRegistration } from "@simplewebauthn/browser";
import { clsx } from "clsx";
import {
  Fingerprint,
  KeyRound,
  Laptop,
  LifeBuoy,
  Lock,
  LockKeyhole,
  LogOut,
  MonitorSmartphone,
  Plus,
  RotateCcw,
  ShieldCheck,
  ShieldOff,
  ShieldPlus,
  Smartphone,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError } from "@/lib/api";
import { useCan } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { ACTION_LABELS, humanize } from "@/lib/audit-actions";
import { CANCELLED, authKeyFor, useStepUp } from "@/lib/step-up";
import { createWithPrf, passkeySignInSupported } from "@/lib/webauthn-prf";
import { useDialogs } from "./dialogs";
import { MfaEnroll } from "./mfa-enroll";
import { PasswordChecklist } from "./password-rules";
import { Modal } from "./modal";
import { StrengthMeter } from "./strength-meter";
import { Badge, Button, ErrorText, Field, Spinner } from "./ui";
import { formatDate } from "@/lib/format";
import { currentBranding } from "@/lib/branding";

/*
 * Own and any. Sign-in security has two sides, and this file draws both with the same rows:
 *   own:  you, on your own account (Your account, or your row on Administration -> Users). Register passkeys, set up the
 *         authenticator app, end sessions, change your password, join recovery escrow. Each behind a self-service
 *         permission the organization may take out of the Member role; then the row says who manages it instead.
 *   any:  an administrator, on someone else. Only ever takes things away (reset, remove, sign out); nobody can add a
 *         passkey or an authenticator for someone else, because those are made on that person's own device.
 */

const msg = (e: unknown) => (e instanceof ApiError ? (e.code === "INVALID_CREDENTIALS" ? "That is not your account password." : e.message) : "That did not work");

/** The self-service actions the organization lets this person use (from the menu the server builds). */
export function useSelfService() {
  return {
    passkeys: useCan("account.action.passkeys"),
    mfa: useCan("account.action.mfa"),
    sessions: useCan("account.action.sessions"),
    password: useCan("account.action.password"),
    escrow: useCan("account.action.escrow"),
    activity: useCan("account.action.activity"),
  };
}

const TONE = { ok: "bg-ok-soft text-ok", warn: "bg-warn-soft text-warn", neutral: "bg-raised text-muted" } as const;

/** One part of sign-in security: what it is, how it stands, and the actions that fit who is looking. */
export function SecurityRow({
  icon: Icon,
  title,
  state,
  tone = "neutral",
  actions,
  children,
}: {
  icon: LucideIcon;
  title: string;
  state: ReactNode;
  tone?: keyof typeof TONE;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="rounded-xl p-3 ring-1 ring-line">
      <div className="flex flex-wrap items-center gap-3">
        <span className={clsx("grid h-9 w-9 shrink-0 place-items-center rounded-xl", TONE[tone])}>
          <Icon className="h-[18px] w-[18px]" aria-hidden />
        </span>
        {/* Wide enough to read: on a phone the actions move to the next line instead of squeezing the text. */}
        <span className="min-w-[11rem] flex-1 text-sm">
          <span className="block font-semibold">{title}</span>
          <span className="block text-xs text-muted">{state}</span>
        </span>
        {actions && <span className="flex flex-wrap items-center gap-1.5">{actions}</span>}
      </div>
      {children && <div className="mt-3 border-t border-line pt-3">{children}</div>}
    </li>
  );
}

/** Shown in place of the buttons when the organization took this self-service permission out of the Member role. */
export function Managed() {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-raised px-2.5 py-1 text-xs font-semibold text-muted ring-1 ring-line">
      <Lock className="h-3.5 w-3.5" aria-hidden /> Managed by your organization
    </span>
  );
}

const rel = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
export function ago(iso: string | null): string {
  if (!iso) return "never";
  const d = (new Date(iso).getTime() - Date.now()) / 1000;
  const a = Math.abs(d);
  if (a < 60) return "just now";
  if (a < 3600) return rel.format(Math.round(d / 60), "minute");
  if (a < 86_400) return rel.format(Math.round(d / 3600), "hour");
  if (a < 30 * 86_400) return rel.format(Math.round(d / 86_400), "day");
  return formatDate(iso);
}

/** "Chrome on Windows" from a user-agent string. It is a label for recognising a device, not a security check. */
export function describeAgent(ua: string | null): { text: string; mobile: boolean } {
  if (!ua) return { text: "Unknown device", mobile: false };
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "A browser";
  const os = /Windows/.test(ua) ? "Windows" : /iPhone|iPad|iOS/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS|Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return { text: os ? `${browser} on ${os}` : browser, mobile: /iPhone|iPad|Android|Mobile/.test(ua) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Own: passkeys

interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  signIn: boolean;
}

/** Your passkeys. Registering one runs on this device, for you; nobody can do it for someone else. */
export function PasskeysRow({ onChanged }: { onChanged?: () => void }) {
  const can = useSelfService().passkeys;
  const { toast } = useDialogs();
  const { run } = useStepUp();
  const [list, setList] = useState<Passkey[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => setList((await api<{ passkeys: Passkey[] }>("GET", "/auth/passkeys")).passkeys), []);
  useEffect(() => {
    load().catch(() => setList([]));
  }, [load]);

  async function remove(p: Passkey) {
    setError(null);
    try {
      const done = await run(() => api("DELETE", `/auth/passkeys/${p.id}`), {
        confirm: true,
        destructive: true,
        title: `Remove the passkey "${p.name}"?`,
        message: "That device can no longer be used to sign in.",
        confirmLabel: "Remove passkey",
      });
      if (done === CANCELLED) return;
      toast(`Removed the passkey "${p.name}".`);
      await load();
      onChanged?.();
    } catch (e) {
      setError(msg(e));
    }
  }

  const n = list?.length ?? 0;
  return (
    <>
      {adding && (
        <RegisterPasskeyDialog
          onClose={() => setAdding(false)}
          onDone={async (text) => {
            setAdding(false);
            toast(text);
            await load();
            onChanged?.();
          }}
        />
      )}
      <SecurityRow
        icon={Fingerprint}
        title="Passkeys"
        tone={n ? "ok" : "neutral"}
        state={list === null ? "Loading…" : n ? `${n} registered. Asked for at sign-in as a second factor.` : "None yet. A passkey on this device can stand in for codes from the app."}
        actions={
          can ? (
            <Button size="sm" variant="soft" icon={Plus} onClick={() => setAdding(true)}>
              Register a passkey
            </Button>
          ) : (
            <Managed />
          )
        }
      >
        {(n > 0 || error) && (
          <>
            <ErrorText error={error} />
            <ul aria-label="Your passkeys" className="divide-y divide-line">
              {(list ?? []).map((p) => (
                <li key={p.id} className="flex flex-wrap items-center gap-2 py-2 text-sm first:pt-0 last:pb-0">
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{p.name}</span> {p.signIn && <Badge tone="brand">signs in</Badge>}
                    <span className="block text-xs text-muted">Last used {ago(p.lastUsedAt)}</span>
                  </span>
                  {can && (
                    <Button size="sm" variant="ghost" icon={Trash2} aria-label={`Remove passkey ${p.name}`} onClick={() => void remove(p)}>
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </SecurityRow>
    </>
  );
}

function RegisterPasskeyDialog({ onClose, onDone }: { onClose: () => void; onDone: (text: string) => void }) {
  const { account } = useSession();
  const { run, ensure } = useStepUp();
  const [canPrf, setCanPrf] = useState(false);
  useEffect(() => setCanPrf(passkeySignInSupported()), []);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const name = String(f.get("name")).trim();
    setBusy(true);
    setError(null);
    try {
      // Both steps need the password confirmed recently: asked now (in a popup) if it would run out during the ceremony.
      if (!(await ensure())) return setBusy(false);
      const signIn = !!f.get("signIn") && !!account;
      const optionsJSON = await api<Parameters<typeof startRegistration>[0]["optionsJSON"]>("POST", "/auth/passkeys/register/options", signIn ? { signIn: true } : {});
      if (!signIn) {
        const response = await startRegistration({ optionsJSON });
        if ((await run(() => api("POST", "/auth/passkeys/register/verify", { name, response }))) === CANCELLED) return setBusy(false);
        return onDone(`Registered "${name}". It is asked for when you sign in.`);
      }
      const salt = PASSKEY_SIGNIN_SALT; // the one sign-in input: sign-in asks before anyone is known
      const { response, prf } = await createWithPrf(optionsJSON, fromB64u(salt));
      const body: Record<string, unknown> = { name, response };
      if (prf) body.prf = { salt, envelope: await wrapAccountKeyForPasskey(prf, account!.accountKey, response.id) };
      if ((await run(() => api("POST", "/auth/passkeys/register/verify", body))) === CANCELLED) return setBusy(false);
      onDone(prf ? `Registered "${name}". It can sign you in and unlock your vault.` : `Registered "${name}" as a second factor: this device cannot sign in with it alone.`);
    } catch (err) {
      setError(err instanceof Error && err.name === "NotAllowedError" ? "The device did not create a passkey (cancelled or timed out)." : msg(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="Register a passkey" description="For your own account, on this device. Your browser asks for your fingerprint, face, PIN or security key." size="sm" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field name="name" label="Passkey name" required maxLength={60} placeholder="Work laptop" autoFocus hint="So you can tell your passkeys apart later." />
        {canPrf && (
          <label className="flex items-start gap-2.5 rounded-xl bg-raised p-3 text-sm">
            <input type="checkbox" name="signIn" className="mt-0.5 h-4 w-4 accent-brand" />
            <span>
              <span className="block font-semibold">Also sign in and unlock my vault with it</span>
              <span className="block text-xs text-muted">Needs a PIN or biometric. Anyone who can unlock this device can then open your vault, so use it only on devices you trust.</span>
            </span>
          </label>
        )}
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" icon={Fingerprint} loading={busy}>
            Register passkey
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Own: authenticator app

/** Your authenticator app. Where the organization requires two-step verification, it can only be replaced, not turned off. */
export function AuthenticatorRow({ onChanged }: { onChanged?: () => void }) {
  const can = useSelfService().mfa;
  const { toast } = useDialogs();
  const [state, setState] = useState<{ enabled: boolean; backupCodesLeft: number } | null>(null);
  const [required, setRequired] = useState(false);
  const [dialog, setDialog] = useState<"setup" | "off" | null>(null);
  const load = useCallback(async () => setState(await api("GET", "/auth/mfa")), []);
  useEffect(() => {
    load().catch(() => undefined);
    api<{ mfaRequired?: boolean }>("GET", "/auth/registration").then((r) => setRequired(!!r.mfaRequired), () => undefined);
  }, [load]);

  const done = async (text: string) => {
    setDialog(null);
    toast(text);
    await load();
    onChanged?.();
  };
  const on = !!state?.enabled;
  return (
    <>
      {dialog === "setup" && <SetupAuthenticatorDialog onClose={() => setDialog(null)} onDone={() => void done("Two-step verification is on.")} />}
      {dialog === "off" && <TurnOffAuthenticatorDialog onClose={() => setDialog(null)} onDone={() => void done("Two-step verification is off.")} />}
      <SecurityRow
        icon={on ? ShieldCheck : ShieldOff}
        title="Authenticator app"
        tone={state === null ? "neutral" : on ? "ok" : "warn"}
        state={state === null ? "Loading…" : on ? `On. ${state.backupCodesLeft} backup ${state.backupCodesLeft === 1 ? "code" : "codes"} left.${required ? " Required by your organization." : ""}` : "Off. Sign-in asks for your password only."}
        actions={
          state === null ? null : !can ? (
            <Managed />
          ) : !on ? (
            <Button size="sm" variant="soft" icon={Smartphone} onClick={() => setDialog("setup")}>
              Set up
            </Button>
          ) : required ? null : (
            <Button size="sm" variant="ghost" icon={ShieldOff} onClick={() => setDialog("off")}>
              Turn off
            </Button>
          )
        }
      />
    </>
  );
}

function SetupAuthenticatorDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { email } = useSession();
  const { run } = useStepUp();
  const [details, setDetails] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function start(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const made = await run(() => api<{ secret: string; otpauthUri: string }>("POST", "/auth/mfa/setup"));
      if (made !== CANCELLED) setDetails(made);
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Authenticator app" size={details ? "md" : "sm"} onClose={onClose}>
      {details ? (
        <MfaEnroll
          email={email ?? ""}
          details={details}
          intro="Each sign-in will ask for a code from your phone, on top of your password."
          onVerify={async (code) => (await api<{ backupCodes: string[] }>("POST", "/auth/mfa/enable", { code })).backupCodes}
          onDone={onDone}
        />
      ) : (
        <form onSubmit={start} className="space-y-4">
          <p className="text-sm text-muted">Scan a QR code with Google Authenticator, Microsoft Authenticator or any app that shows 6-digit codes. You may be asked for your account password first.</p>
          <ErrorText error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Continue
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function TurnOffAuthenticatorDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { run } = useStepUp();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const code = String(f.get("code"));
      if ((await run(() => api("POST", "/auth/mfa/disable", { code }))) === CANCELLED) return setBusy(false);
      onDone();
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }
  return (
    <Modal title="Turn off the authenticator app?" description="Sign-in will ask for your password only (and a passkey, if you have one)." size="sm" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field name="code" label="A code from the app, or a backup code" required autoFocus autoComplete="one-time-code" />
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" loading={busy}>
            Turn off
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Own: sessions

interface SessionRow {
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

/** Everywhere you are signed in. Anything you do not recognise can be ended. */
export function SessionsRow({ onChanged }: { onChanged?: () => void }) {
  const can = useSelfService().sessions;
  const { toast } = useDialogs();
  const { run: confirmed } = useStepUp();
  const [rows, setRows] = useState<SessionRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => setRows((await api<{ sessions: SessionRow[] }>("GET", "/auth/sessions")).sessions), []);
  useEffect(() => {
    load().catch(() => setRows([]));
  }, [load]);

  async function run(fn: () => Promise<string>) {
    setError(null);
    try {
      toast(await fn());
      await load();
      onChanged?.();
    } catch (e) {
      setError(msg(e));
    }
  }
  const end = (s: SessionRow) =>
    run(async () => {
      await api("DELETE", `/auth/sessions/${s.id}`);
      return `Ended the session on ${describeAgent(s.userAgent).text}.`;
    });
  const endOthers = () =>
    run(async () => {
      const r = await confirmed(() => api<{ revoked: number }>("POST", "/auth/sessions/revoke-others"), {
        confirm: true,
        destructive: true,
        title: "End every other session?",
        message: "Every other device is signed out now. This one stays signed in.",
        confirmLabel: "End other sessions",
      });
      if (r === CANCELLED) return "Nothing was ended.";
      return r.revoked === 0 ? "There were no other sessions." : `Ended ${r.revoked} other ${r.revoked === 1 ? "session" : "sessions"}.`;
    });

  const forgetTrusted = () =>
    run(async () => {
      const r = await api<{ removed: number }>("POST", "/auth/trusted-browsers/forget");
      return r.removed === 0 ? "No browser was trusted." : `Forgot ${r.removed} trusted ${r.removed === 1 ? "browser" : "browsers"}: they ask for the code again.`;
    });
  const others = (rows ?? []).filter((r) => !r.current).length;
  return (
    <SecurityRow
      icon={MonitorSmartphone}
      title="Devices and sessions"
      state={rows === null ? "Loading…" : `Signed in on ${rows.length} ${rows.length === 1 ? "device" : "devices"}.`}
      actions={
        <span className="flex flex-wrap gap-1.5">
          {!can ? (
            <Managed />
          ) : (
            others > 0 && (
              <Button size="sm" variant="ghost" icon={LogOut} onClick={() => void endOthers()}>
                End all others
              </Button>
            )
          )}
          {/* browsers trusted to skip the two-step code (ADR-014) */}
          <Button size="sm" variant="ghost" onClick={() => void forgetTrusted()}>
            Forget trusted browsers
          </Button>
        </span>
      }
    >
      {rows && rows.length > 0 && (
        <>
          <ErrorText error={error} />
          <ul aria-label="Your sessions" className="divide-y divide-line">
            {rows.map((s) => {
              const d = describeAgent(s.userAgent);
              const Icon = d.mobile ? Smartphone : Laptop;
              return (
                <li key={s.id} className="flex flex-wrap items-center gap-3 py-2 text-sm first:pt-0 last:pb-0">
                  <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{d.text}</span> {s.current && <Badge tone="ok">this device</Badge>}
                    <span className="block truncate text-xs text-muted">
                      {s.ip ?? "Unknown address"}, active {ago(s.lastSeenAt)}
                    </span>
                  </span>
                  {can && !s.current && (
                    <Button size="sm" variant="ghost" aria-label={`End the session on ${d.text}`} onClick={() => void end(s)}>
                      End
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </SecurityRow>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Own: account password and vault passphrase

/** The two secrets only you know. Nobody can reset them for you: they never reach the server. */
export function SecretsRows() {
  const can = useSelfService().password;
  const { separatePassphrase } = useSession();
  const [dialog, setDialog] = useState<"password" | "passphrase" | null>(null);
  return (
    <>
      <SecurityRow
        icon={KeyRound}
        title="Account password"
        state="Signs you in and confirms sensitive actions. Only you know it, so nobody can reset it for you."
        actions={
          can ? (
            <Button size="sm" variant="ghost" onClick={() => setDialog("password")}>
              Change password
            </Button>
          ) : (
            <Managed />
          )
        }
      />
      <SecurityRow
        icon={LockKeyhole}
        title="Vault passphrase"
        tone={separatePassphrase ? "ok" : "neutral"}
        state={separatePassphrase ? "Separate from your account password. It never leaves this browser." : "Your account password unlocks your vault too. A separate passphrase means the password alone is not enough."}
        actions={
          can ? (
            <Button size="sm" variant={separatePassphrase ? "ghost" : "soft"} onClick={() => setDialog("passphrase")}>
              {separatePassphrase ? "Change passphrase" : "Set a passphrase"}
            </Button>
          ) : (
            <Managed />
          )
        }
      />
      {dialog === "password" && <ChangePasswordDialog onClose={() => setDialog(null)} />}
      {dialog === "passphrase" && <PassphraseDialog onClose={() => setDialog(null)} />}
    </>
  );
}

function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const { logout, separatePassphrase, email } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const problem = passwordProblem(next, email, currentBranding().passwordMinLength);
    if (problem) return setError(problem);
    if (next !== f.get("confirm")) return setError("The new passwords do not match.");
    setBusy(true);
    setError(null);
    try {
      const currentAuthKey = await authKeyFor(String(f.get("current")));
      await api("POST", "/auth/account-password/change", { ...(await newAccountPassword(next)), currentAuthKey });
      await logout(); // the server signed every session out
      router.replace("/login");
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Change your account password"
      description={`Every device is signed out, this one too.${separatePassphrase ? "" : " Your vault keeps unlocking with your current password, which becomes your vault passphrase."}`}
      size="sm"
      onClose={onClose}
    >
      <form onSubmit={submit} className="space-y-4">
        <Field name="current" type="password" label="Current account password" required autoFocus autoComplete="current-password" />
        <div>
          <Field name="next" type="password" label="New account password" required minLength={currentBranding().passwordMinLength} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          <StrengthMeter password={next} />
          <PasswordChecklist password={next} email={email} />
        </div>
        <Field name="confirm" type="password" label="Confirm new account password" required autoComplete="new-password" />
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            Change account password
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function PassphraseDialog({ onClose }: { onClose: () => void }) {
  const { account, separatePassphrase, markSeparatePassphrase, email } = useSession();
  const { ask } = useStepUp();
  const { toast } = useDialogs();
  const [error, setError] = useState<string | null>(null);
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!account) return;
    const f = new FormData(e.currentTarget);
    const problem = passwordProblem(next, email, currentBranding().passwordMinLength);
    if (problem) return setError(problem);
    if (next !== f.get("confirm")) return setError("The passphrases do not match.");
    const current = String(f.get("current") ?? "");
    if (separatePassphrase && current === next) return setError("The new passphrase is the same as the current one.");
    setBusy(true);
    setError(null);
    try {
      // Changing it asks for the current one first, even though the vault is open (say, by a passkey): someone at an
      // unlocked screen must not be able to replace it (ADR-015). Checked here, in the browser, the only place that can.
      if (separatePassphrase) {
        const keys = await api<LoginKeys>("GET", "/auth/keys");
        const ok = await unlockAccount(current, keys).then(
          () => true,
          () => false,
        );
        if (!ok) {
          setBusy(false);
          return setError("That is not your current vault passphrase.");
        }
      }
      // Always asked here: the passphrase must differ from the password, which only the typed password can tell.
      const confirmed = await ask({
        title: "Confirm it's you",
        message: "Enter your account password to set the passphrase.",
        check: (password) => (password === next ? "Choose a passphrase that is different from your account password. Cancel and pick another." : null),
      });
      if (!confirmed) return setBusy(false);
      // The Account Key is open in this tab already; it is simply wrapped again under the new passphrase.
      await api("POST", "/auth/passphrase/change", await rewrapForNewPassphrase(account.accountKey, next));
      markSeparatePassphrase();
      toast(separatePassphrase ? "Vault passphrase changed." : "Vault passphrase set. Use it to unlock from now on.");
      onClose();
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }
  return (
    <Modal
      title={separatePassphrase ? "Change your vault passphrase" : "Set a vault passphrase"}
      description="It unlocks your vault after sign-in and after the auto-lock. Passkeys you registered to unlock your vault keep opening it. It never leaves this browser, so keep your Recovery Key: nobody can reset it."
      size="sm"
      onClose={onClose}
    >
      <form onSubmit={submit} className="space-y-4">
        {separatePassphrase && (
          <Field name="current" type="password" label="Current vault passphrase" required autoFocus autoComplete="off" hint="Needed even when your vault is open, for example with a passkey." />
        )}
        <div>
          <Field name="next" type="password" label="New vault passphrase" required minLength={currentBranding().passwordMinLength} autoFocus={!separatePassphrase} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          <StrengthMeter password={next} />
          <PasswordChecklist password={next} email={email} />
        </div>
        <Field name="confirm" type="password" label="Confirm new vault passphrase" required autoComplete="new-password" />
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            {separatePassphrase ? "Change vault passphrase" : "Set vault passphrase"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Own: recovery

interface EscrowStatus {
  orgId: string;
  enabled: boolean;
  publicKey: string | null;
  fingerprint: string | null;
  enrolled: boolean;
}

/** Your Recovery Key, and (if your organization offers it) your choice about recovery escrow. */
export function RecoveryRows({ onChanged }: { onChanged?: () => void }) {
  const can = useSelfService().escrow;
  const { account } = useSession();
  const { confirm, toast } = useDialogs();
  const [escrow, setEscrow] = useState<EscrowStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => setEscrow(await api<EscrowStatus>("GET", "/escrow")), []);
  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  async function join() {
    if (!escrow?.publicKey || !account) return;
    setError(null);
    // worked out here from the key we would seal to, so a swapped key cannot hide behind the server's label
    let fp: string | null = null;
    try {
      fp = await fingerprint(fromB64u(escrow.publicKey));
    } catch {
      // a key that does not decode is refused below
    }
    if (!fp || fp !== escrow.fingerprint) return setError("Your organization's Escrow Key does not match its fingerprint, so you cannot join. Tell your administrator.");
    const ok = await confirm({
      title: "Join recovery escrow?",
      message: (
        <>
          An owner holding the organization&apos;s Escrow Key can then issue you a new Recovery Key if you lose yours. They could also use it to take over your account; every use is audited and you are told. Check
          this fingerprint with your administrator first: <code className="font-mono font-semibold">{fp}</code>
        </>
      ),
      confirmLabel: "Join escrow",
    });
    if (!ok) return;
    setError(null);
    try {
      await api("POST", "/escrow/enroll", { envelope: await sealAccountKeyToEscrow(escrow.publicKey, account.accountKey, escrow.orgId) });
      toast("You joined recovery escrow.");
      await load();
      onChanged?.();
    } catch (e) {
      setError(msg(e));
    }
  }
  async function leave() {
    if (!(await confirm({ title: "Leave recovery escrow?", message: "Your escrowed copy is deleted. A lost Recovery Key can then no longer be replaced.", confirmLabel: "Leave escrow", destructive: true }))) return;
    setError(null);
    try {
      await api("DELETE", "/escrow/enroll");
      toast("You left recovery escrow.");
      await load();
      onChanged?.();
    } catch (e) {
      setError(msg(e));
    }
  }

  return (
    <>
      <SecurityRow icon={LifeBuoy} title="Recovery Key" state="Opens your account on the “Forgot your password” page if you forget your password. Keep it offline; it is the only way back in." />
      {escrow?.enabled && (
        <SecurityRow
          icon={ShieldPlus}
          title="Recovery escrow"
          tone={escrow.enrolled ? "ok" : "neutral"}
          state={escrow.enrolled ? "Joined. An owner can issue you a new Recovery Key if you lose yours." : "Not joined. Your organization offers it; it is your choice."}
          actions={
            !can ? (
              <Managed />
            ) : escrow.enrolled ? (
              <Button size="sm" variant="ghost" onClick={() => void leave()}>
                Leave
              </Button>
            ) : (
              <Button size="sm" variant="soft" onClick={() => void join()}>
                Join
              </Button>
            )
          }
        >
          {error ? <ErrorText error={error} /> : undefined}
        </SecurityRow>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Own: activity

interface ActivityEvent {
  seq: string;
  at: string;
  action: string;
  outcome: "success" | "failure";
  ip: string | null;
  by: string | null;
}

/** Plain words for the events people see about their own account; anything else shows its name. */
const ACTIVITY: Record<string, string> = {
  "auth.login": "Signed in",
  "auth.logout": "Signed out",
  "auth.step_up": "Confirmed your password",
  "auth.password_change": "Changed the account password",
  "auth.passphrase_change": "Changed the vault passphrase",
  "auth.recover": "Recovered the account with the Recovery Key",
  "auth.mfa_enable": "Turned on the authenticator app",
  "auth.mfa_disable": "Turned off the authenticator app",
  "auth.passkey_add": "Registered a passkey",
  "auth.passkey_remove": "Removed a passkey",
  "session.revoke": "Ended a session",
  "session.revoke_all": "Ended all other sessions",
  "member.mfa_reset": "Reset your two-step verification",
  "member.passkeys_reset": "Removed your passkeys",
  "member.sessions_revoke": "Signed you out everywhere",
  "member.suspend": "Suspended your account",
  "member.reactivate": "Reactivated your account",
  "member.activation_renew": "Sent you a new activation link",
  "role.assign": "Changed your roles",
  "escrow.enroll": "Joined recovery escrow",
  "escrow.withdraw": "Left recovery escrow",
  "escrow.recovery_issue": "Issued you a new Recovery Key",
  "vault.create": "Created a vault",
  "vault.rename": "Renamed a vault",
  "vault.delete": "Deleted a vault",
  "vault.rotate_key": "Replaced a vault key",
  "item.create": "Added an item",
  "item.update": "Changed an item",
  "item.delete": "Moved an item to the recycle bin",
  "item.restore": "Restored an item",
  "item.purge": "Erased an item for good",
  "item.relocate": "Moved an item to another vault",
  "folder.create": "Created a folder",
  "folder.delete": "Deleted a folder",
  "folder.restore": "Restored a folder",
  "trash.empty": "Emptied the recycle bin",
  "template.create": "Created a template",
  "template.update": "Changed a template",
  "template.delete": "Deleted a template",
  "template.assign": "Chose a template for new items",
  "library.create": "Created a template library",
  "attachment.upload": "Added an attachment",
  "sharing.create": "Shared a vault",
  "sharing.revoke": "Stopped sharing a vault",
  "scope.share": "Shared a folder or item",
  "scope.unshare": "Stopped sharing a folder or item",
  "transfer.export_encrypted": "Exported an encrypted backup",
};

/** Your own wording first ("Changed your roles"), else the administrators' plain words, else the name itself. */
const describeAction = (action: string): string => ACTIVITY[action] ?? ACTION_LABELS[action] ?? humanize(action);

/** What you did, and what someone else did to your account. The full log is for auditors; this is yours. */
export function ActivityList() {
  const [events, setEvents] = useState<ActivityEvent[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const page = useCallback(async (before?: string) => {
    try {
      const r = await api<{ events: ActivityEvent[]; hasMore: boolean }>("GET", `/account/activity?limit=15${before ? `&before=${before}` : ""}`);
      setEvents((e) => (before ? [...(e ?? []), ...r.events] : r.events));
      setMore(r.hasMore);
    } catch (e) {
      setError(msg(e));
      setEvents((x) => x ?? []);
    }
  }, []);
  useEffect(() => {
    void page();
  }, [page]);

  if (events === null) return <Spinner />;
  return (
    <div className="space-y-3">
      <ErrorText error={error} />
      {events.length === 0 && !error && <p className="text-sm text-muted">Nothing yet.</p>}
      <ol aria-label="Your activity" className="divide-y divide-line">
        {events.map((e) => (
          <li key={e.seq} className="flex items-start gap-3 py-2.5 text-sm first:pt-0">
            <span aria-hidden className={clsx("mt-1.5 h-2 w-2 shrink-0 rounded-full", e.outcome === "failure" ? "bg-danger" : e.by ? "bg-[rgb(var(--brass))]" : "bg-ok")} />
            <span className="min-w-0 flex-1">
              <span className="font-medium">{describeAction(e.action)}</span> {e.outcome === "failure" && <Badge tone="danger">failed</Badge>}
              <span className="block text-xs text-muted">
                {e.by ? `By ${e.by}` : "By you"}, {ago(e.at)}
                {e.ip ? ` from ${e.ip}` : ""}
              </span>
            </span>
          </li>
        ))}
      </ol>
      {more && (
        <Button size="sm" variant="ghost" onClick={() => void page(events[events.length - 1]?.seq)}>
          Show older
        </Button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Any: an administrator looking at someone else

export interface MemberSecurity {
  email: string;
  mfa: { totp: boolean; backupCodesLeft: number; passkeys: number };
  sessions: number;
}

/**
 * Someone else's sign-in, as an administrator sees it: the same rows, with actions that only take things away. Adding a
 * passkey or an app is not offered: those are made on that person's own device.
 */
export function OthersSecurityRows({
  u,
  can,
  onResetMfa,
  onResetPasskeys,
  onSignOut,
}: {
  u: MemberSecurity;
  can: { mfa: boolean; passkeys: boolean; sessions: boolean };
  onResetMfa: () => void;
  onResetPasskeys: () => void;
  onSignOut: () => void;
}) {
  return (
    <>
      <SecurityRow
        icon={u.mfa.totp ? ShieldCheck : ShieldOff}
        title="Authenticator app"
        tone={u.mfa.totp ? "ok" : "warn"}
        state={u.mfa.totp ? `On. ${u.mfa.backupCodesLeft} backup codes left.` : "Not set up. They are asked to at their next sign-in where it is required."}
        actions={
          can.mfa && u.mfa.totp ? (
            <Button size="sm" variant="ghost" icon={RotateCcw} onClick={onResetMfa}>
              Reset
            </Button>
          ) : null
        }
      />
      <SecurityRow
        icon={Fingerprint}
        title="Passkeys"
        tone={u.mfa.passkeys ? "ok" : "neutral"}
        state={u.mfa.passkeys ? `${u.mfa.passkeys} registered. Only they can register more, on their own device.` : "None. Only they can register one, on their own device."}
        actions={
          can.passkeys && u.mfa.passkeys > 0 ? (
            <Button size="sm" variant="ghost" icon={Trash2} onClick={onResetPasskeys}>
              Remove all
            </Button>
          ) : null
        }
      />
      <SecurityRow
        icon={MonitorSmartphone}
        title="Sessions"
        state={u.sessions ? `Signed in on ${u.sessions} ${u.sessions === 1 ? "device" : "devices"}.` : "Not signed in."}
        actions={
          can.sessions && u.sessions > 0 ? (
            <Button size="sm" variant="ghost" icon={LogOut} onClick={onSignOut}>
              Sign out everywhere
            </Button>
          ) : null
        }
      />
    </>
  );
}
