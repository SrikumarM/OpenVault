"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { FirstSignIn, type FirstSignInDetails } from "@/components/first-sign-in";
import { MfaEnroll, type EnrollDetails } from "@/components/mfa-enroll";
import { Check, MonitorCheck } from "lucide-react";
import { Button, Card, Centered, ErrorText, Field, Notice } from "@/components/ui";
import { formatDate } from "@/lib/format";
import { readLanding } from "@/lib/landing";
import { ApiError } from "@/lib/api";
import { passkeySignInSupported } from "@/lib/webauthn-prf";
import { endedMessage, useSession } from "@/lib/session";

export default function Login() {
  const router = useRouter();
  const { status, email, login, completeEnrollment, loginWithPasskey, signInWithPasskey, completePasskeyMfa, answerTrustOffer, trustOffer, unlock, logout, separatePassphrase, ended, locked: lockedBy } = useSession();
  // A passkey sign-in that also wants the code from the authenticator app (unless this browser is trusted).
  const [passkeyCode, setPasskeyCode] = useState(false);
  const [trustBusy, setTrustBusy] = useState(false);
  // Right password, no second factor yet: set one up here before the session starts (and stay for the backup codes).
  const [enroll, setEnroll] = useState<{ email: string; password: string; details: EnrollDetails } | null>(null);
  // Right temporary password from an administrator: the account is set up here first (and stays for the Recovery Key).
  const [first, setFirst] = useState<{ email: string; password: string; details: FirstSignInDetails } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [needCode, setNeedCode] = useState(false);
  const [methods, setMethods] = useState<string[]>([]);
  // Asked after the first render: the server cannot know what this browser supports, and a different first render
  // would not match the server's HTML.
  const [canPasskey, setCanPasskey] = useState(false);
  useEffect(() => setCanPasskey(passkeySignInSupported()), []);

  useEffect(() => {
    // "Trust this browser?" is answered first, then the app opens.
    if (status === "unlocked" && !enroll && !first && !trustOffer) router.replace(readLanding());
  }, [status, router, enroll, first, trustOffer]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      if (status === "locked") await unlock(String(f.get("password")));
      else await login(String(f.get("email")), String(f.get("password")), String(f.get("totp") ?? "") || undefined);
    } catch (err) {
      if (err instanceof ApiError && err.code === "PASSWORD_SETUP_REQUIRED") {
        setFirst({ email: String(f.get("email")).trim().toLowerCase(), password: String(f.get("password")), details: err.details as FirstSignInDetails });
        return;
      }
      if (err instanceof ApiError && err.code === "MFA_ENROLLMENT_REQUIRED") {
        setEnroll({ email: String(f.get("email")), password: String(f.get("password")), details: err.details as EnrollDetails });
        return;
      }
      if (err instanceof ApiError && err.code === "MFA_REQUIRED") {
        setMethods((err.details as { methods?: string[] } | undefined)?.methods ?? ["totp"]);
        setNeedCode(true);
        return;
      }
      if (err instanceof ApiError && err.code === "INVALID_CODE") return setError("Invalid verification code");
      if (err instanceof ApiError && err.code === "ACCOUNT_SUSPENDED") return setError(err.message);
      if (status === "locked") return setError(separatePassphrase ? "Wrong vault passphrase" : "Wrong account password");
      // One message for every failure, so the form never reveals which part was wrong.
      setError("Invalid email or account password");
    } finally {
      setBusy(false);
    }
  }

  async function usePasskey(e: React.MouseEvent<HTMLButtonElement>) {
    const form = e.currentTarget.form!;
    const f = new FormData(form);
    setBusy(true);
    setError(null);
    try {
      await loginWithPasskey(String(f.get("email")), String(f.get("password")));
    } catch (err) {
      setError(err instanceof ApiError && err.code === "INVALID_CODE" ? "That passkey was not accepted" : "The passkey could not be used");
    } finally {
      setBusy(false);
    }
  }

  async function passkeyOnly(e: React.MouseEvent<HTMLButtonElement>) {
    const typed = new FormData(e.currentTarget.form!).get("email");
    const who = status === "locked" ? email : String(typed ?? "");
    if (!who) return setError("Enter your email first");
    setBusy(true);
    setError(null);
    try {
      await signInWithPasskey(who);
    } catch (err) {
      if (err instanceof ApiError && err.code === "PASSKEY_MFA_REQUIRED") {
        setPasskeyCode(true);
        return;
      }
      setError("That passkey could not sign you in. Use your account password instead.");
    } finally {
      setBusy(false);
    }
  }

  /** The code after a passkey: the passkey proved who you are, the code is the second step. */
  async function submitPasskeyCode(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await completePasskeyMfa(String(new FormData(e.currentTarget).get("totp") ?? "").trim());
      setPasskeyCode(false);
    } catch (err) {
      if (err instanceof ApiError && err.code === "TICKET_EXPIRED") {
        setPasskeyCode(false);
        return setError(err.message);
      }
      setError(err instanceof ApiError && err.code === "INVALID_CODE" ? "Invalid verification code" : err instanceof ApiError ? err.message : "That did not work");
    } finally {
      setBusy(false);
    }
  }

  const locked = status === "locked";
  // Why you are here, when it was not your own doing: told plainly instead of a bare sign-in form.
  const why = locked
    ? lockedBy?.why === "idle"
      ? `Locked after ${lockedBy.minutes} ${lockedBy.minutes === 1 ? "minute" : "minutes"} without activity. You're still signed in.`
      : lockedBy?.why === "hidden"
        ? "Locked while this window was in the background. You're still signed in."
        : null
    : status === "anonymous"
      ? endedMessage(ended)
      : null;
  if (first) {
    return (
      <Centered>
        <FirstSignIn email={first.email} temporary={first.password} details={first.details} onRestart={() => setFirst(null)} />
      </Centered>
    );
  }
  if (enroll) {
    return (
      <Centered>
        <div className="surface p-6 sm:p-7">
          <MfaEnroll
            email={enroll.email}
            details={enroll.details}
            onVerify={(code) => completeEnrollment(enroll.details.ticket, code, enroll.password)}
            onDone={() => {
              setEnroll(null);
              router.replace(readLanding());
            }}
            restart={() => setEnroll(null)}
          />
        </div>
      </Centered>
    );
  }
  if (trustOffer) {
    const days = trustOffer.days;
    const answer = async (yes: boolean) => {
      setTrustBusy(true);
      try {
        await answerTrustOffer(yes);
      } catch {
        // not trusted: the next sign-in asks for the code, which is the safe side
      } finally {
        setTrustBusy(false);
      }
    };
    return (
      <Centered>
        <Card title="Trust this browser?" icon={MonitorCheck}>
          <div className="space-y-4 text-sm">
            <p>
              You signed in with your password and a code. If this is <strong>your own device</strong>, this browser can skip the code for the next{" "}
              <strong>
                {days} {days === 1 ? "day" : "days"}
              </strong>
              .
            </p>
            <ul className="space-y-1.5 text-muted">
              <li className="flex gap-2">
                <Check className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden /> Your account password is still asked at every sign-in.
              </li>
              <li className="flex gap-2">
                <Check className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden /> Only this browser on this device is trusted, until {formatDate(Date.now() + days * 86_400_000)}.
              </li>
              <li className="flex gap-2">
                <Check className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden /> You can forget trusted browsers any time in Your account; changing your password does it too.
              </li>
            </ul>
            <Notice tone="warn">Do not trust a shared or public computer.</Notice>
            <div className="flex flex-col gap-2 sm:flex-row-reverse">
              <Button className="sm:flex-1" loading={trustBusy} onClick={() => void answer(true)}>
                Yes, trust for {days} {days === 1 ? "day" : "days"}
              </Button>
              <Button className="sm:flex-1" variant="ghost" disabled={trustBusy} onClick={() => void answer(false)}>
                No, always ask for the code
              </Button>
            </div>
          </div>
        </Card>
      </Centered>
    );
  }
  if (passkeyCode) {
    return (
      <Centered>
        <Card title="Enter your code">
          <form onSubmit={submitPasskeyCode} className="space-y-3">
            <p className="text-sm text-muted">Your passkey was accepted. Enter the code from your authenticator app to finish signing in.</p>
            <Field name="totp" label="Verification code" required autoFocus autoComplete="one-time-code" hint="From your authenticator app, or a backup code." />
            <ErrorText error={error} />
            <Button type="submit" className="w-full" loading={busy}>
              Sign in
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              onClick={() => {
                setPasskeyCode(false);
                setError(null);
              }}
            >
              Back
            </Button>
          </form>
        </Card>
      </Centered>
    );
  }
  return (
    <Centered>
      <Card title={locked ? "Vault locked" : "Sign in"}>
        {why && (
          <Notice tone={locked ? "info" : "warn"} className="-mt-1 mb-4">
            {why}
          </Notice>
        )}
        {locked && separatePassphrase && <p className="-mt-2 mb-3 text-sm text-muted">You are signed in. Enter your vault passphrase to open your data.</p>}
        <form onSubmit={submit} className="space-y-3">
          {locked ? (
            <p className="text-sm text-muted">{email}</p>
          ) : (
            <Field name="email" type="email" label="Email" required autoComplete="username" />
          )}
          <Field
            name="password"
            type="password"
            label={locked && separatePassphrase ? "Vault passphrase" : "Account password"}
            required
            autoComplete={locked && separatePassphrase ? "off" : "current-password"}
            autoFocus={locked}
            // Typed, not pasted (the organization's choice): pasting and dropping text here are turned off.
            onPaste={(e) => {
              e.preventDefault();
              setError("Type your password: pasting is turned off on this page.");
            }}
            onDrop={(e) => e.preventDefault()}
            hint="Type it in: pasting is turned off here."
          />
          {needCode && !locked && methods.includes("totp") && (
            <Field name="totp" label="Verification code" required autoFocus autoComplete="one-time-code" hint="From your authenticator app, or a backup code." />
          )}
          <ErrorText error={error} />
          <Button type="submit" className="w-full" disabled={busy}>
            {busy ? "Unlocking…" : locked ? "Unlock" : "Sign in"}
          </Button>
          {needCode && !locked && methods.includes("passkey") && (
            <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={usePasskey}>
              Use a passkey
            </Button>
          )}
          {/* a passkey registered to unlock opens the vault, with or without a separate passphrase (ADR-015) */}
          {canPasskey && (
            <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={passkeyOnly}>
              {locked ? "Unlock with a passkey" : "Sign in with a passkey"}
            </Button>
          )}
          <Link href="/recover" className="block text-center text-sm font-medium text-brand hover:underline">
            Forgot your password or passphrase?
          </Link>
          {locked && (
            <Button type="button" variant="ghost" className="w-full" onClick={logout}>
              Sign out
            </Button>
          )}
        </form>
      </Card>
    </Centered>
  );
}
