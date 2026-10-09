"use client";

import { recoverAccountKey, recoveryAuthKeyFor, rewrapForNewPassword } from "@pm/crypto";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Button, Card, Centered, ErrorText, Field } from "@/components/ui";
import { api } from "@/lib/api";

export default function Recover() {
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const email = String(f.get("email"));
    const recoveryKey = String(f.get("recoveryKey")).trim();
    const pw = String(f.get("password"));
    if (pw.length < 12) return setError("Use at least 12 characters.");
    if (pw !== f.get("confirm")) return setError("Passwords do not match.");
    setBusy(true);
    setError(null);
    try {
      const { recoveryEnvelope } = await api<{ recoveryEnvelope: string }>("POST", "/auth/recover/start", { email });
      // Opening the envelope proves locally that the Recovery Key is right, before anything is changed.
      const accountKey = await recoverAccountKey(recoveryKey, recoveryEnvelope);
      const recoveryAuthKey = await recoveryAuthKeyFor(recoveryKey);
      const rewrapped = await rewrapForNewPassword(accountKey, pw);
      await api("POST", "/auth/recover/complete", { email, recoveryAuthKey, ...rewrapped });
      setDone(true);
    } catch {
      setError("Recovery failed. Check the email address and Recovery Key.");
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <Centered>
        <Card title="Password reset">
          <p className="mb-4 text-sm">Your master password was changed and all sessions were signed out. Your data is untouched.</p>
          <Link href="/login" className="text-sm font-medium text-brand hover:underline">
            Sign in
          </Link>
        </Card>
      </Centered>
    );
  }
  return (
    <Centered>
      <Card title="Recover with your Recovery Key">
        <form onSubmit={submit} className="space-y-3">
          <Field name="email" type="email" label="Email" required autoComplete="username" />
          <Field name="recoveryKey" label="Recovery Key" required autoComplete="off" spellCheck={false} />
          <Field name="password" type="password" label="New master password" required minLength={12} autoComplete="new-password" />
          <Field name="confirm" type="password" label="Confirm new master password" required autoComplete="new-password" />
          <ErrorText error={error} />
          <Button type="submit" className="w-full" disabled={busy}>
            {busy ? "Working…" : "Reset password"}
          </Button>
          <Link href="/login" className="block text-center text-sm font-medium text-brand hover:underline">
            Back to sign in
          </Link>
        </form>
      </Card>
    </Centered>
  );
}
