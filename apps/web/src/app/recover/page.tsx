"use client";

import { newAccountPassword, recoverAccountKey, recoveryAuthKeyFor, rewrapForNewPassphrase } from "@pm/crypto";
import { SecretFields, readSecrets } from "@/components/secret-fields";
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
    const secrets = readSecrets(f);
    if ("error" in secrets) return setError(secrets.error);
    setBusy(true);
    setError(null);
    try {
      const { recoveryEnvelope } = await api<{ recoveryEnvelope: string }>("POST", "/auth/recover/start", { email });
      // Opening the envelope proves locally that the Recovery Key is right, before anything is changed.
      const accountKey = await recoverAccountKey(recoveryKey, recoveryEnvelope);
      const recoveryAuthKey = await recoveryAuthKeyFor(recoveryKey);
      // Both secrets are set again: a new sign-in proof, and the same Account Key under the new passphrase.
      const login = await newAccountPassword(secrets.password);
      const vault = await rewrapForNewPassphrase(accountKey, secrets.passphrase);
      await api("POST", "/auth/recover/complete", { email, recoveryAuthKey, ...login, ...vault });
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
          <p className="mb-4 text-sm">Your account password and vault passphrase were changed and all sessions were signed out. Your data is untouched.</p>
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
          <SecretFields newLabel="New " />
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
