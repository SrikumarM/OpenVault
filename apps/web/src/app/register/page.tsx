"use client";

import { createAccount } from "@pm/crypto";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState, type FormEvent } from "react";
import { FlowSteps, MfaEnroll, type EnrollDetails } from "@/components/mfa-enroll";
import { RecoveryKeyStep } from "@/components/recovery-key-step";
import { PasswordFields, readPassword } from "@/components/secret-fields";
import { Button, Centered, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";

const STEPS = ["Account", "Two-step", "Recovery Key"];

/** Joining from an invitation or an activation link: one password, the authenticator app if required, the Recovery Key. */
function Form() {
  const router = useRouter();
  const token = useSearchParams().get("token") ?? undefined;
  const { login, completeEnrollment } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [account, setAccount] = useState<{ email: string; password: string; recoveryKey: string } | null>(null);
  const [enroll, setEnroll] = useState<EnrollDetails | null>(null);
  const [step, setStep] = useState(0);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const email = String(f.get("email"));
    const pw = readPassword(f);
    if ("error" in pw) return setError(pw.error);
    setBusy(true);
    setError(null);
    try {
      const created = await createAccount(pw.password);
      await api("POST", "/auth/register", { email, token, ...created.material });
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
      setError(err instanceof ApiError ? err.message : "Registration failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="surface p-6 sm:p-7">
      <FlowSteps steps={enroll || step === 0 ? STEPS : STEPS.filter((_, i) => i !== 1)} current={enroll || step === 0 ? step : step === 2 ? 1 : 0} />
      {step === 0 && (
        <form onSubmit={submit} className="space-y-4">
          <div>
            <h1 className="text-xl font-extrabold">Create your account</h1>
            <p className="mt-1 text-sm text-muted">Choose your password. You can create your own vaults once you are in.</p>
          </div>
          <Field name="email" type="email" label="Email" required autoComplete="username" />
          <PasswordFields />
          <ErrorText error={error} />
          <Button type="submit" className="w-full" disabled={busy} loading={busy}>
            {busy ? "Creating your keys…" : "Register"}
          </Button>
        </form>
      )}
      {step === 1 && account && enroll && <MfaEnroll email={account.email} details={enroll} onVerify={(code) => completeEnrollment(enroll.ticket, code, account.password)} onDone={() => setStep(2)} />}
      {step === 2 && account && <RecoveryKeyStep recoveryKey={account.recoveryKey} onDone={() => router.replace("/vault")} />}
    </div>
  );
}

export default function Register() {
  return (
    <Centered>
      <Suspense>
        <Form />
      </Suspense>
    </Centered>
  );
}
