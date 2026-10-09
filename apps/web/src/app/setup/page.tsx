"use client";

import { createAccount, sealOrgName } from "@pm/crypto";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { SecretFields, readSecrets } from "@/components/secret-fields";
import { Button, Card, Centered, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";

export default function Setup() {
  const router = useRouter();
  const { login } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const get = (k: string) => String(f.get(k) ?? "");
    const email = get("email");
    const secrets = readSecrets(f);
    if ("error" in secrets) return setError(secrets.error);
    setBusy(true);
    setError(null);
    try {
      const created = await createAccount(secrets.password, undefined, secrets.passphrase);
      const orgNameCt = await sealOrgName(created.unlocked.accountKey, get("org"));
      const token = get("token");
      await api("POST", "/setup", { email, orgNameCt, ...created.material }, token ? { "x-setup-token": token } : {});
      await login(email, secrets.password, undefined, secrets.passphrase);
      setRecoveryKey(created.recoveryKey);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Setup failed");
    } finally {
      setBusy(false);
    }
  }

  if (recoveryKey) {
    return (
      <Centered>
        <Card title="Save your Recovery Key">
          <p className="mb-3 text-sm text-muted">
            This is the only way to regain access if you forget your vault passphrase. It is shown once and never stored on the server.
          </p>
          <code className="block select-all break-all rounded-xl border-2 border-dashed border-brand/40 bg-brand-soft p-4 font-mono text-sm font-semibold tracking-wide text-ink">{recoveryKey}</code>
          <label className="mt-4 flex items-center gap-2 text-sm">
            <input type="checkbox" className="h-4 w-4 accent-brand" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I have stored it somewhere safe
          </label>
          <Button className="mt-4 w-full" disabled={!saved} onClick={() => router.replace("/vault")}>
            Continue
          </Button>
        </Card>
      </Centered>
    );
  }

  return (
    <Centered>
      <Card title="Create the owner account">
        <form onSubmit={submit} className="space-y-3">
          <Field name="org" label="Organization name" required maxLength={100} />
          <Field name="email" type="email" label="Email" required autoComplete="username" />
          <SecretFields />
          <Field name="token" label="Setup token (if configured)" autoComplete="off" />
          <ErrorText error={error} />
          <Button type="submit" className="w-full" disabled={busy}>
            {busy ? "Deriving keys…" : "Create account"}
          </Button>
        </form>
      </Card>
    </Centered>
  );
}
