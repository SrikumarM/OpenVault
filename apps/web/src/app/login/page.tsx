"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Button, Card, Centered, ErrorText, Field } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { passkeySignInSupported } from "@/lib/webauthn-prf";
import { useSession } from "@/lib/session";

export default function Login() {
  const router = useRouter();
  const { status, email, login, loginWithPasskey, signInWithPasskey, unlock, logout } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [needCode, setNeedCode] = useState(false);
  const [methods, setMethods] = useState<string[]>([]);

  useEffect(() => {
    if (status === "unlocked") router.replace("/vault");
  }, [status, router]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      if (status === "locked") await unlock(String(f.get("password")));
      else await login(String(f.get("email")), String(f.get("password")), String(f.get("totp") ?? "") || undefined);
    } catch (err) {
      if (err instanceof ApiError && err.code === "MFA_REQUIRED") {
        setMethods((err.details as { methods?: string[] } | undefined)?.methods ?? ["totp"]);
        setNeedCode(true);
        return;
      }
      if (err instanceof ApiError && err.code === "INVALID_CODE") return setError("Invalid verification code");
      // One message for every failure, so the form never reveals which part was wrong.
      setError("Invalid email or master password");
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
    } catch {
      setError("That passkey could not sign you in. Use your master password instead.");
    } finally {
      setBusy(false);
    }
  }

  const locked = status === "locked";
  return (
    <Centered>
      <Card title={locked ? "Vault locked" : "Sign in"}>
        <form onSubmit={submit} className="space-y-3">
          {locked ? (
            <p className="text-sm text-muted">{email}</p>
          ) : (
            <Field name="email" type="email" label="Email" required autoComplete="username" />
          )}
          <Field name="password" type="password" label="Master password" required autoComplete="current-password" autoFocus={locked} />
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
          {passkeySignInSupported() && (
            <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={passkeyOnly}>
              {locked ? "Unlock with a passkey" : "Sign in with a passkey"}
            </Button>
          )}
          <Link href="/recover" className="block text-center text-sm font-medium text-brand hover:underline">
            Forgot your master password?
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
