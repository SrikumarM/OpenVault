"use client";

import { createAccount, sealOrgName } from "@pm/crypto";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { FlowSteps, MfaEnroll, type EnrollDetails } from "@/components/mfa-enroll";
import { RecoveryKeyStep } from "@/components/recovery-key-step";
import { PasswordFields, readPassword } from "@/components/secret-fields";
import { Button, Centered, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { RestoreFromBackup } from "./restore";

const STEPS = ["Account", "Two-step", "Recovery Key"];

/**
 * First run: the owner account and the organization. One password (no vault yet, no separate passphrase: both can
 * come later), then the authenticator app when the organization requires it, then the Recovery Key, shown once.
 * Or, on a new server, an existing organization restored from a backup (ADR-019).
 */
export default function Setup() {
  const router = useRouter();
  const { login, completeEnrollment } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [account, setAccount] = useState<{ email: string; password: string; recoveryKey: string } | null>(null);
  const [enroll, setEnroll] = useState<EnrollDetails | null>(null);
  const [step, setStep] = useState(0);
  const [restoring, setRestoring] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const get = (k: string) => String(f.get(k) ?? "");
    const email = get("email");
    const pw = readPassword(f);
    if ("error" in pw) return setError(pw.error);
    setBusy(true);
    setError(null);
    try {
      const created = await createAccount(pw.password);
      const orgNameCt = await sealOrgName(created.unlocked.accountKey, get("org"));
      await api("POST", "/setup", { email, orgNameCt, ...created.material }, { "x-setup-token": get("token").trim() });
      setAccount({ email, password: pw.password, recoveryKey: created.recoveryKey });
      try {
        await login(email, pw.password);
        setStep(2);
      } catch (err) {
        if (!(err instanceof ApiError && err.code === "MFA_ENROLLMENT_REQUIRED")) throw err;
        setEnroll(err.details as EnrollDetails);
        setStep(1);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Setup failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Centered>
      <div className="surface p-6 sm:p-7">
        {step === 0 && (
          <div role="tablist" aria-label="How to set up this server" className="mb-5 grid grid-cols-2 gap-1 rounded-xl bg-raised p-1 text-sm font-semibold">
            {([[false, "New organization"], [true, "Restore from a backup"]] as const).map(([value, label]) => (
              <button
                key={label}
                type="button"
                role="tab"
                aria-selected={restoring === value}
                onClick={() => (setRestoring(value), setError(null))}
                className={restoring === value ? "rounded-lg bg-panel px-3 py-1.5 text-brand shadow-sm" : "rounded-lg px-3 py-1.5 text-muted hover:text-ink"}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {step === 0 && restoring && <RestoreFromBackup />}
        {!restoring && <FlowSteps steps={enroll || step === 0 ? STEPS : STEPS.filter((_, i) => i !== 1)} current={enroll || step === 0 ? step : step === 2 ? 1 : 0} />}
        {step === 0 && !restoring && (
          <form onSubmit={submit} className="space-y-4">
            <div>
              <h1 className="text-xl font-extrabold">Create the owner account</h1>
              <p className="mt-1 text-sm text-muted">You manage the organization and invite people. You can create vaults once you are in.</p>
            </div>
            <Field name="org" label="Organization name" required maxLength={100} />
            <Field name="email" type="email" label="Email" required autoComplete="username" />
            <PasswordFields />
            <Field name="token" label="Setup token" required autoComplete="off" hint="Printed in the API server's console when it starts, or SETUP_TOKEN from its .env." />
            <ErrorText error={error} />
            <Button type="submit" className="w-full" disabled={busy} loading={busy}>
              {busy ? "Creating your keys…" : "Create account"}
            </Button>
          </form>
        )}
        {step === 1 && account && enroll && <MfaEnroll email={account.email} details={enroll} onVerify={(code) => completeEnrollment(enroll.ticket, code, account.password)} onDone={() => setStep(2)} />}
        {step === 2 && account && <RecoveryKeyStep recoveryKey={account.recoveryKey} onDone={() => router.replace("/vault")} />}
      </div>
    </Centered>
  );
}
