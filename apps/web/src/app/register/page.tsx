"use client";

import { createAccount } from "@pm/crypto";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState, type FormEvent } from "react";
import { Button, Card, Centered, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";

function Form() {
  const router = useRouter();
  const token = useSearchParams().get("token") ?? undefined;
  const { login } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const email = String(f.get("email"));
    const pw = String(f.get("password"));
    if (pw.length < 12) return setError("Use at least 12 characters.");
    if (pw !== f.get("confirm")) return setError("Passwords do not match.");
    setBusy(true);
    setError(null);
    try {
      const created = await createAccount(pw);
      await api("POST", "/auth/register", { email, token, ...created.material });
      await login(email, pw);
      setRecoveryKey(created.recoveryKey);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Registration failed");
    } finally {
      setBusy(false);
    }
  }

  if (recoveryKey) {
    return (
      <Card title="Save your Recovery Key">
        <code className="block select-all break-all rounded-xl border-2 border-dashed border-brand/40 bg-brand-soft p-4 font-mono text-sm font-semibold tracking-wide text-ink">{recoveryKey}</code>
        <p className="mt-3 text-sm text-muted">Shown once. It is the only way back in if you forget your master password.</p>
        <Button className="mt-4 w-full" onClick={() => router.replace("/vault")}>
          I have saved it
        </Button>
      </Card>
    );
  }
  return (
    <Card title="Create your account">
      <form onSubmit={submit} className="space-y-3">
        <Field name="email" type="email" label="Email" required autoComplete="username" />
        <Field name="password" type="password" label="Master password" required minLength={12} autoComplete="new-password" />
        <Field name="confirm" type="password" label="Confirm master password" required autoComplete="new-password" />
        <ErrorText error={error} />
        <Button type="submit" className="w-full" disabled={busy}>
          {busy ? "Deriving keys…" : "Register"}
        </Button>
      </form>
    </Card>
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
