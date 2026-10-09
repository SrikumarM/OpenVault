"use client";

import { deriveLoginAuthKey, type LoginKeys } from "@pm/crypto";
import { REGISTRATION_METHODS } from "@pm/validation";
import { Building2, KeyRound, LifeBuoy, MonitorSmartphone } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { AppShell } from "@/components/app-shell";
import { Button, Card, ErrorText, Field, Notice, PageHeader, TabStrip } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { AutoLockCard } from "./autolock";
import { MfaCard } from "./mfa";
import { EscrowCard } from "./escrow";
import { PasskeysCard } from "./passkeys";
import { AccountPasswordCard, PassphraseCard } from "./secrets";
import { SessionsCard } from "./sessions";

const LABELS: Record<string, string> = {
  admin_created: "Admin-created accounts",
  invite: "Invitations",
  open: "Open self-registration",
};

/** Re-enter the account password to unlock high-risk actions for a short window. */
async function stepUp(password: string): Promise<void> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  const authKey = await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams);
  await api("POST", "/auth/step-up", { authKey });
}

type Tab = "security" | "sessions" | "recovery" | "organization";

const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong");

export default function Settings() {
  const router = useRouter();
  const { status } = useSession();
  const [methods, setMethods] = useState<string[]>([]);
  const [canAdmin, setCanAdmin] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("security");
  // A link can ask for a tab (?tab=); otherwise the last one used in this browser tab comes back.
  useEffect(() => {
    let t: string | null = new URLSearchParams(window.location.search).get("tab");
    try {
      t ??= window.sessionStorage.getItem("pm.settings.tab");
    } catch {
      /* no storage */
    }
    if (t === "security" || t === "sessions" || t === "recovery" || t === "organization") setTab(t);
  }, []);
  const choose = (t: Tab) => {
    setTab(t);
    try {
      window.sessionStorage.setItem("pm.settings.tab", t);
    } catch {
      /* ignore */
    }
  };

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

  if (status !== "unlocked") return null;

  const shown: Tab = tab === "organization" && !canAdmin ? "security" : tab;
  const tabs = (
    [
      ["security", "Sign-in and security", KeyRound],
      ["sessions", "Sessions and auto-lock", MonitorSmartphone],
      ["recovery", "Recovery", LifeBuoy],
      ...(canAdmin ? ([["organization", "Organization", Building2]] as const) : []),
    ] as const
  ).map((t) => [t[0], t[1], t[2]] as const) as readonly (readonly [Tab, string, typeof KeyRound])[];

  return (
    <AppShell>
      <PageHeader title="Settings" subtitle="Your account, sign-in methods and organization policy." />
      <TabStrip label="Settings sections" tabs={tabs} value={shown} onChange={choose} />
      <ErrorText error={error} />
      {notice && <Notice tone="ok">{notice}</Notice>}

      <div className="max-w-3xl space-y-5">
        <div hidden={shown !== "security"} className="space-y-5">
          <MfaCard />
          <PasskeysCard />
          <AccountPasswordCard />
          <PassphraseCard />
        </div>

        <div hidden={shown !== "sessions"} className="space-y-5">
          <AutoLockCard canAdmin={canAdmin} />
          <SessionsCard />
        </div>

        <div hidden={shown !== "recovery"} className="space-y-5">
          <EscrowCard canAdmin={canAdmin} />
        </div>

        {canAdmin && (
          <div hidden={shown !== "organization"} className="space-y-5">
            <Card title="Add a user">
              <form onSubmit={invite} className="space-y-3">
                <Field name="email" type="email" label="Email" required />
                <select name="kind" aria-label="Kind of account" className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm shadow-sm transition hover:border-brand/40 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15">
                  <option value="invite">Invitation (they choose their password)</option>
                  <option value="user">Admin-created account</option>
                </select>
                <div>
                  <Button type="submit">Create link</Button>
                </div>
              </form>
            </Card>
            <Card title="Who can register">
              <form onSubmit={saveMethods} className="space-y-3">
                {REGISTRATION_METHODS.map((m) => (
                  <label key={m} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" name={m} defaultChecked={methods.includes(m)} key={methods.join() + m} /> {LABELS[m]}
                  </label>
                ))}
                <Field name="password" type="password" label="Confirm with account password" required autoComplete="current-password" />
                <Button type="submit">Save</Button>
              </form>
            </Card>
          </div>
        )}
      </div>
    </AppShell>
  );
}
