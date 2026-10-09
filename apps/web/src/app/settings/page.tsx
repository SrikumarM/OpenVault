"use client";

import { deriveLoginAuthKey, rewrapForNewPassword, type LoginKeys } from "@pm/crypto";
import { REGISTRATION_METHODS } from "@pm/validation";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { AppShell } from "@/components/app-shell";
import { Button, Card, ErrorText, Field, Notice, PageHeader } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { AutoLockCard } from "./autolock";
import { MfaCard } from "./mfa";
import { EscrowCard } from "./escrow";
import { PasskeysCard } from "./passkeys";
import { SessionsCard } from "./sessions";

const LABELS: Record<string, string> = {
  admin_created: "Admin-created accounts",
  invite: "Invitations",
  open: "Open self-registration",
};

/** Re-enter the master password to unlock high-risk actions for a short window. */
async function stepUp(password: string): Promise<void> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  const authKey = await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams);
  await api("POST", "/auth/step-up", { authKey });
}

const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong");

export default function Settings() {
  const router = useRouter();
  const { status, account, logout } = useSession();
  const [methods, setMethods] = useState<string[]>([]);
  const [canAdmin, setCanAdmin] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  useEffect(() => {
    if (status !== "unlocked") return;
    api<{ methods: string[] }>("GET", "/settings/registration")
      .then((r) => setMethods(r.methods))
      .catch(() => setCanAdmin(false));
  }, [status]);

  async function saveMethods(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    try {
      await stepUp(String(f.get("password")));
      const next = REGISTRATION_METHODS.filter((m) => f.get(m));
      await api("PUT", "/settings/registration", { methods: next });
      setMethods(next);
      setNotice("Registration methods saved.");
    } catch (err) {
      setError(errMsg(err));
    }
  }

  async function invite(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    try {
      const kind = String(f.get("kind"));
      const email = String(f.get("email"));
      const r =
        kind === "user"
          ? await api<{ activationToken?: string; inviteToken?: undefined }>("POST", "/users", { email })
          : await api<{ inviteToken?: string; activationToken?: undefined }>("POST", "/invitations", { email });
      const token = r.activationToken ?? r.inviteToken;
      if (!token) return setNotice(`The link was emailed to ${email}. It works once.`);
      setNotice(`Send this link to ${email} (shown once): ${location.origin}/register?token=${token}`);
    } catch (err) {
      setError(errMsg(err));
    }
  }

  async function changePassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!account) return;
    const f = new FormData(e.currentTarget);
    const next = String(f.get("next"));
    if (next.length < 12) return setError("Use at least 12 characters.");
    if (next !== f.get("confirm")) return setError("Passwords do not match.");
    setError(null);
    try {
      const keys = await api<LoginKeys>("GET", "/auth/keys");
      const currentAuthKey = await deriveLoginAuthKey(String(f.get("current")), keys.kdfSalt, keys.kdfParams);
      const rewrapped = await rewrapForNewPassword(account.accountKey, next);
      await api("POST", "/auth/password/change", { ...rewrapped, currentAuthKey });
      await logout(); // every session is revoked server-side
      router.replace("/login");
    } catch (err) {
      setError(errMsg(err));
    }
  }

  if (status !== "unlocked") return null;

  return (
    <AppShell>
      <PageHeader title="Settings" subtitle="Your account, sign-in methods and organization policy." />
      <ErrorText error={error} />
      {notice && (
        <Notice tone="ok">{notice}</Notice>
      )}

      {canAdmin && (
        <>
          <Card title="Who can register">
            <form onSubmit={saveMethods} className="space-y-3">
              {REGISTRATION_METHODS.map((m) => (
                <label key={m} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name={m} defaultChecked={methods.includes(m)} key={methods.join() + m} /> {LABELS[m]}
                </label>
              ))}
              <Field name="password" type="password" label="Confirm with master password" required autoComplete="current-password" />
              <Button type="submit">Save</Button>
            </form>
          </Card>
          <Card title="Add a user">
            <form onSubmit={invite} className="space-y-3">
              <Field name="email" type="email" label="Email" required />
              <select name="kind" className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm shadow-sm transition hover:border-brand/40 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15">
                <option value="invite">Invitation (they choose their password)</option>
                <option value="user">Admin-created account</option>
              </select>
              <div>
                <Button type="submit">Create link</Button>
              </div>
            </form>
          </Card>
        </>
      )}

      <AutoLockCard canAdmin={canAdmin} />
      <SessionsCard />
      <MfaCard />
      <PasskeysCard />
      <EscrowCard canAdmin={canAdmin} />

      <Card title="Change master password">
        <form onSubmit={changePassword} className="space-y-3">
          <Field name="current" type="password" label="Current password" required autoComplete="current-password" />
          <Field name="next" type="password" label="New password" required minLength={12} autoComplete="new-password" />
          <Field name="confirm" type="password" label="Confirm new password" required autoComplete="new-password" />
          <Button type="submit">Change password</Button>
          <p className="text-xs text-muted">All sessions are signed out. Your data stays readable because only the key wrapping changes.</p>
        </form>
      </Card>
    </AppShell>
  );
}
