"use client";

import { deriveLoginAuthKey, type LoginKeys } from "@pm/crypto";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Card, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";

async function stepUp(password: string): Promise<void> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  await api("POST", "/auth/step-up", { authKey: await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams) });
}

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong");

export function MfaCard() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [left, setLeft] = useState(0);
  const [pending, setPending] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [backup, setBackup] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const s = await api<{ enabled: boolean; backupCodesLeft: number }>("GET", "/auth/mfa");
    setEnabled(s.enabled);
    setLeft(s.backupCodesLeft);
  }, []);
  useEffect(() => {
    load().catch(() => setEnabled(null));
  }, [load]);

  async function start(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    try {
      await stepUp(String(new FormData(e.currentTarget).get("password")));
      setPending(await api("POST", "/auth/mfa/setup"));
    } catch (err) {
      setError(msg(err));
    }
  }

  async function confirm(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    try {
      const r = await api<{ backupCodes: string[] }>("POST", "/auth/mfa/enable", { code: String(new FormData(e.currentTarget).get("code")) });
      setBackup(r.backupCodes);
      setPending(null);
      await load();
    } catch (err) {
      setError(msg(err));
    }
  }

  async function disable(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    try {
      await stepUp(String(f.get("password")));
      await api("POST", "/auth/mfa/disable", { code: String(f.get("code")) });
      await load();
    } catch (err) {
      setError(msg(err));
    }
  }

  if (enabled === null) return null;
  return (
    <Card title="Two-step verification">
      <ErrorText error={error} />
      {backup && (
        <div className="mb-3 rounded-xl border border-line bg-raised p-4 text-sm">
          <p className="mb-2 font-medium">Backup codes (shown once). Each works one time if you lose your phone.</p>
          <ul className="grid grid-cols-2 gap-1 font-mono">
            {backup.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <Button variant="ghost" className="mt-2" onClick={() => setBackup(null)}>
            I saved them
          </Button>
        </div>
      )}
      {pending ? (
        <form onSubmit={confirm} className="space-y-3 text-sm">
          <p>Add this key to your authenticator app, then enter the 6-digit code it shows.</p>
          <code className="block break-all rounded-lg bg-panel p-2 font-mono text-xs">{pending.secret}</code>
          <a href={pending.otpauthUri} className="font-medium text-brand hover:underline">
            Open in authenticator app
          </a>
          <Field name="code" label="Code" inputMode="numeric" required autoComplete="one-time-code" />
          <Button type="submit">Turn on</Button>
        </form>
      ) : enabled ? (
        <form onSubmit={disable} className="space-y-3">
          <p className="text-sm text-muted">On. {left} backup codes left.</p>
          <Field name="password" type="password" label="Account password" required autoComplete="current-password" />
          <Field name="code" label="Current code or backup code" required autoComplete="one-time-code" />
          <Button type="submit" variant="danger">
            Turn off
          </Button>
        </form>
      ) : (
        <form onSubmit={start} className="space-y-3">
          <p className="text-sm text-muted">Ask for a code from an authenticator app when signing in.</p>
          <Field name="password" type="password" label="Account password" required autoComplete="current-password" />
          <Button type="submit">Set up</Button>
        </form>
      )}
    </Card>
  );
}
