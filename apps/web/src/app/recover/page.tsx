"use client";

import { recoverAccountKey, recoveryAuthKeyFor, rewrapForNewPassword } from "@pm/crypto";
import { PasswordFields, readPassword } from "@/components/secret-fields";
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
    const pw = readPassword(f);
    if ("error" in pw) return setError(pw.error);
    setBusy(true);
    setError(null);
    try {
      const { recoveryEnvelope } = await api<{ recoveryEnvelope: string }>("POST", "/auth/recover/start", { email });
      // Opening the envelope proves locally that the Recovery Key is right, before anything is changed.
      const accountKey = await recoverAccountKey(recoveryKey, recoveryEnvelope);
      const recoveryAuthKey = await recoveryAuthKeyFor(recoveryKey);
      // A new password: a new sign-in proof, and the same Account Key under a key from it (so the data is untouched).
      // A separate vault passphrase, if there was one, is replaced by this password; it can be set again in Your account.
      await api("POST", "/auth/recover/complete", { email, recoveryAuthKey, ...(await rewrapForNewPassword(accountKey, pw.password)) });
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
          <p className="mb-4 text-sm">Your account password was changed and all sessions were signed out. Your data is untouched. Two-step verification stays as it was.</p>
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
          <PasswordFields newLabel="New " />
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
