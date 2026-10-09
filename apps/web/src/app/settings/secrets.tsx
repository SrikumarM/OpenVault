"use client";

import { deriveLoginAuthKey, newAccountPassword, rewrapForNewPassphrase, type LoginKeys } from "@pm/crypto";
import { KeyRound, LockKeyhole } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { useDialogs } from "@/components/dialogs";
import { StrengthMeter } from "@/components/strength-meter";
import { Button, Card, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");

async function authKeyFor(password: string): Promise<string> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  return deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams);
}

/** The account password: it signs you in and confirms risky actions. Changing it signs every device out. */
export function AccountPasswordCard() {
  const router = useRouter();
  const { logout, separatePassphrase } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (next.length < 12) return setError("Use at least 12 characters.");
    if (next !== f.get("confirm")) return setError("The new passwords do not match.");
    setBusy(true);
    setError(null);
    try {
      const currentAuthKey = await authKeyFor(String(f.get("current")));
      await api("POST", "/auth/account-password/change", { ...(await newAccountPassword(next)), currentAuthKey });
      await logout(); // every session is signed out by the server
      router.replace("/login");
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }

  return (
    <Card title="Account password" icon={KeyRound}>
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm text-muted">
          Signs you in, with 2-step verification, and confirms sensitive actions. Changing it signs out every device.
          {!separatePassphrase && " Your vault keeps unlocking with your current password, which becomes your vault passphrase."}
        </p>
        <Field name="current" type="password" label="Current account password" required autoComplete="current-password" />
        <div>
          <Field name="next" type="password" label="New account password" required minLength={12} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          <StrengthMeter password={next} />
        </div>
        <Field name="confirm" type="password" label="Confirm new account password" required autoComplete="new-password" />
        <ErrorText error={error} />
        <Button type="submit" loading={busy}>
          Change account password
        </Button>
      </form>
    </Card>
  );
}

/** The vault passphrase: it unlocks the data and never leaves this browser. Changing it keeps everyone signed in. */
export function PassphraseCard() {
  const { account, separatePassphrase, markSeparatePassphrase } = useSession();
  const { toast } = useDialogs();
  const [error, setError] = useState<string | null>(null);
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [formKey, setFormKey] = useState(0);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!account) return;
    const f = new FormData(e.currentTarget);
    const password = String(f.get("password"));
    if (next.length < 12) return setError("Use at least 12 characters.");
    if (next !== f.get("confirm")) return setError("The passphrases do not match.");
    if (next === password) return setError("Choose a passphrase that is different from your account password.");
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/auth/step-up", { authKey: await authKeyFor(password) });
      // The Account Key is open in this tab already; it is simply wrapped again under the new passphrase.
      await api("POST", "/auth/passphrase/change", await rewrapForNewPassphrase(account.accountKey, next));
      markSeparatePassphrase();
      toast(separatePassphrase ? "Vault passphrase changed." : "Vault passphrase set. Use it to unlock from now on.");
      setNext("");
      setFormKey((k) => k + 1);
    } catch (err) {
      setError(err instanceof ApiError && err.code === "INVALID_CREDENTIALS" ? "The account password is not right." : msg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Vault passphrase" icon={LockKeyhole}>
      <form key={formKey} onSubmit={submit} className="space-y-3">
        <p className="text-sm text-muted">
          {separatePassphrase
            ? "Unlocks your vault after sign-in, after the auto-lock and after a reload. It never leaves this browser, so the server cannot reset it: keep your Recovery Key."
            : "Right now your account password also unlocks your vault. Set a separate passphrase so that knowing the account password alone is not enough to read your data."}
        </p>
        <Field name="password" type="password" label="Confirm with your account password" required autoComplete="current-password" />
        <div>
          <Field name="next" type="password" label="New vault passphrase" required minLength={12} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          <StrengthMeter password={next} />
        </div>
        <Field name="confirm" type="password" label="Confirm new vault passphrase" required autoComplete="new-password" />
        <ErrorText error={error} />
        <Button type="submit" loading={busy}>
          {separatePassphrase ? "Change vault passphrase" : "Set vault passphrase"}
        </Button>
      </form>
    </Card>
  );
}
