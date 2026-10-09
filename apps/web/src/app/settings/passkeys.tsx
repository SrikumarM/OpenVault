"use client";

import { deriveLoginAuthKey, fromB64u, newPasskeySalt, wrapAccountKeyForPasskey, type LoginKeys } from "@pm/crypto";
import { startRegistration } from "@simplewebauthn/browser";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Card, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useDialogs } from "@/components/dialogs";
import { useSession } from "@/lib/session";
import { createWithPrf, passkeySignInSupported } from "@/lib/webauthn-prf";

interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  signIn: boolean;
}

async function stepUp(password: string): Promise<void> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  await api("POST", "/auth/step-up", { authKey: await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams) });
}

/** Passkeys are a second factor; with PRF they can also unlock the vault in place of the vault passphrase. */
export function PasskeysCard() {
  const { account } = useSession();
  const [list, setList] = useState<Passkey[]>([]);
  const [canPrf, setCanPrf] = useState(false);
  useEffect(() => setCanPrf(passkeySignInSupported()), []);
  const [error, setError] = useState<string | null>(null);
  const { prompt: askText } = useDialogs();
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => setList((await api<{ passkeys: Passkey[] }>("GET", "/auth/passkeys")).passkeys), []);
  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    setNotice(null);
    try {
      await stepUp(String(f.get("password")));
      const wantSignIn = !!f.get("signIn") && !!account;
      const optionsJSON = await api<Parameters<typeof startRegistration>[0]["optionsJSON"]>("POST", "/auth/passkeys/register/options", wantSignIn ? { signIn: true } : {});
      if (!wantSignIn) {
        const response = await startRegistration({ optionsJSON });
        await api("POST", "/auth/passkeys/register/verify", { name: String(f.get("name")), response });
        setNotice("Passkey added. You will be asked for it next time you sign in.");
      } else {
        const salt = newPasskeySalt();
        const { response, prf } = await createWithPrf(optionsJSON, fromB64u(salt));
        const body: Record<string, unknown> = { name: String(f.get("name")), response };
        if (prf) body.prf = { salt, envelope: await wrapAccountKeyForPasskey(prf, account!.accountKey, response.id) };
        await api("POST", "/auth/passkeys/register/verify", body);
        setNotice(
          prf
            ? "Passkey added. It can now sign you in and unlock your vault."
            : "Passkey added as a second factor only: this device does not support signing in with it alone.",
        );
      }
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "The passkey could not be added");
    }
  }

  async function remove(p: Passkey) {
    const password = await askText({ title: `Remove "${p.name}"?`, message: "This device can no longer be used to sign in.", label: "Account password", type: "password", confirmLabel: "Remove passkey", destructive: true });
    if (!password) return;
    setError(null);
    try {
      await stepUp(password);
      await api("DELETE", `/auth/passkeys/${p.id}`);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not remove the passkey");
    }
  }

  return (
    <Card title="Passkeys">
      <ErrorText error={error} />
      {notice && <p role="status" className="mb-2 text-sm">{notice}</p>}
      <ul className="mb-3 space-y-1 text-sm">
        {list.length === 0 && <li className="text-muted">No passkeys yet.</li>}
        {list.map((p) => (
          <li key={p.id} className="flex items-center justify-between gap-2">
            <span>
              {p.name} {p.signIn && <span className="rounded border border-line px-1 text-xs">sign-in</span>}{" "}
              <span className="text-muted">{p.lastUsedAt ? `last used ${new Date(p.lastUsedAt).toLocaleDateString()}` : "never used"}</span>
            </span>
            <Button type="button" variant="ghost" onClick={() => remove(p)}>
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <form onSubmit={add} className="space-y-3">
        <Field name="name" label="Passkey name" required maxLength={60} placeholder="Laptop" />
        <Field name="password" type="password" label="Confirm with account password" required autoComplete="current-password" />
        {canPrf && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" name="signIn" className="mt-1" />
            <span>
              Let this passkey sign me in and unlock my vault
              <span className="block text-xs text-muted">
                Needs a device PIN or biometric. Anyone who can unlock this device with it can open your vault, so use it only on devices you trust. Sensitive actions still ask for your account password.
              </span>
            </span>
          </label>
        )}
        <Button type="submit">Add a passkey</Button>
      </form>
    </Card>
  );
}
