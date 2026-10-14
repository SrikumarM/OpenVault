"use client";

import { createAccount, deriveLoginAuthKey, type LoginKeys } from "@pm/crypto";
import { KeyRound, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { FlowSteps, MfaEnroll, type EnrollDetails } from "./mfa-enroll";
import { RecoveryKeyStep } from "./recovery-key-step";
import { PasswordFields, readPassword } from "./secret-fields";
import { Button, ErrorText } from "./ui";
import { currentBranding } from "@/lib/branding";

/** What the server answers when a temporary password was right: no session yet, a ticket to finish setting up. */
export interface FirstSignInDetails {
  ticket: string;
  mustChange: boolean;
  kdfSalt: string;
  kdfParams: LoginKeys["kdfParams"];
}

/**
 * Signing in for the first time with a temporary password from an administrator. Their keys are created now, in this
 * browser, from a password of their own (required unless the administrator allowed keeping the temporary one), then the
 * authenticator app if the organization requires it, then the Recovery Key. A real sequence, so the steps are numbered.
 */
export function FirstSignIn({ email, temporary, details, onRestart }: { email: string; temporary: string; details: FirstSignInDetails; onRestart: () => void }) {
  const router = useRouter();
  const { login, completeEnrollment } = useSession();
  const [step, setStep] = useState<"choose" | "keep" | "mfa" | "recovery">(details.mustChange ? "choose" : "keep");
  const [password, setPassword] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [enroll, setEnroll] = useState<EnrollDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);

  /** Creates the keys from this password, activates the account, then signs in with it like any other time. */
  async function finish(chosen: string, own: boolean) {
    setBusy(true);
    setError(null);
    try {
      const created = await createAccount(chosen);
      // The new password's login key under the temporary password's salt: lets the server refuse the temporary one again.
      const reuseCheck = own ? await deriveLoginAuthKey(chosen, details.kdfSalt, details.kdfParams) : undefined;
      await api("POST", "/auth/first-sign-in", { ticket: details.ticket, ...created.material, ...(reuseCheck ? { reuseCheck } : {}) });
      setPassword(chosen);
      setRecoveryKey(created.recoveryKey);
      try {
        await login(email, chosen);
        setStep("recovery");
      } catch (err) {
        if (!(err instanceof ApiError && err.code === "MFA_ENROLLMENT_REQUIRED")) throw err;
        setEnroll(err.details as EnrollDetails);
        setStep("mfa");
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "SETUP_EXPIRED") setExpired(true);
      setError(err instanceof ApiError ? err.message : "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function choose(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const pw = readPassword(new FormData(e.currentTarget), email);
    if ("error" in pw) return setError(pw.error);
    if (pw.password === temporary) return setError("Choose a password different from the temporary one.");
    void finish(pw.password, true);
  }

  const steps = ["Your password", "Two-step", "Recovery Key"];
  const current = step === "choose" || step === "keep" ? 0 : step === "mfa" ? 1 : 2;
  return (
    <div className="surface p-6 sm:p-7">
      <FlowSteps steps={steps} current={current} />
      {step === "choose" && (
        <form onSubmit={choose} className="space-y-4">
          <div>
            <span className="mb-3 grid h-11 w-11 place-items-center rounded-2xl bg-brand-soft text-brand">
              <KeyRound className="h-5 w-5" aria-hidden />
            </span>
            <h1 className="text-xl font-extrabold">Choose your own password</h1>
            <p className="mt-1 text-sm text-muted">
              Your administrator gave you a temporary password. Choose one that only you know: it protects your vault, and nobody can reset it for you. Signed in as{" "}
              <strong className="font-semibold text-ink">{email}</strong>.
            </p>
          </div>
          <PasswordFields newLabel="New " email={email} />
          <ErrorText error={error} />
          {expired ? (
            <Button type="button" className="w-full" onClick={onRestart}>
              Sign in again
            </Button>
          ) : (
            <Button type="submit" className="w-full" loading={busy}>
              {busy ? "Creating your keys…" : "Set password and continue"}
            </Button>
          )}
        </form>
      )}
      {step === "keep" && (
        <div className="space-y-4">
          <div>
            <span className="mb-3 grid h-11 w-11 place-items-center rounded-2xl bg-brand-soft text-brand">
              <ShieldCheck className="h-5 w-5" aria-hidden />
            </span>
            <h1 className="text-xl font-extrabold">Welcome to {currentBranding().appName}</h1>
            <p className="mt-1 text-sm text-muted">
              Your administrator created your account and allowed you to keep the password they gave you. They know that password, so choosing your own is
              safer: it protects your vault.
            </p>
          </div>
          <ErrorText error={error} />
          {expired ? (
            <Button type="button" className="w-full" onClick={onRestart}>
              Sign in again
            </Button>
          ) : (
            <div className="grid gap-2">
              <Button type="button" className="w-full" onClick={() => (setError(null), setStep("choose"))}>
                Choose my own password
              </Button>
              <Button type="button" variant="ghost" className="w-full" loading={busy} onClick={() => void finish(temporary, false)}>
                Keep the temporary password
              </Button>
            </div>
          )}
        </div>
      )}
      {step === "mfa" && enroll && <MfaEnroll email={email} details={enroll} onVerify={(code) => completeEnrollment(enroll.ticket, code, password)} onDone={() => setStep("recovery")} restart={onRestart} />}
      {step === "recovery" && <RecoveryKeyStep recoveryKey={recoveryKey} onDone={() => router.replace("/vault")} />}
    </div>
  );
}
