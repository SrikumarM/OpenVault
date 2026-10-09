"use client";

import { createAccount } from "@pm/crypto";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState, type FormEvent } from "react";
import { SecretFields, readSecrets } from "@/components/secret-fields";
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
    const secrets = readSecrets(f);
    if ("error" in secrets) return setError(secrets.error);
    setBusy(true);
    setError(null);
    try {
      const created = await createAccount(secrets.password, undefined, secrets.passphrase);
      await api("POST", "/auth/register", { email, token, ...created.material });
      await login(email, secrets.password, undefined, secrets.passphrase);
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
        <p className="mt-3 text-sm text-muted">Shown once. It is the only way back in if you forget your vault passphrase.</p>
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
        <SecretFields />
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
