"use client";

import { useState } from "react";
import { StrengthMeter } from "./strength-meter";
import { Field } from "./ui";

/**
 * The two secrets of an account, chosen together: the account password (signs in, confirms risky actions) and the
 * vault passphrase (unlocks the data, never leaves the browser). `newLabel` ("New ") is put in front of the labels.
 */
export function SecretFields({ newLabel = "" }: { newLabel?: string }) {
  const name = (base: string) => (newLabel ? `${newLabel}${base.toLowerCase()}` : base);
  const [pw, setPw] = useState("");
  const [pp, setPp] = useState("");
  return (
    <div className="space-y-3">
      <div>
        <Field
          name="password"
          type="password"
          label={name("Account password")}
          required
          minLength={12}
          autoComplete="new-password"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          hint="Signs you in, together with 2-step verification. Only a key derived from it reaches the server."
        />
        <StrengthMeter password={pw} />
      </div>
      <Field name="confirm" type="password" label={`Confirm ${newLabel.toLowerCase()}account password`} required autoComplete="new-password" />
      <div>
        <Field
          name="passphrase"
          type="password"
          label={name("Vault passphrase")}
          required
          minLength={12}
          autoComplete="new-password"
          value={pp}
          onChange={(e) => setPp(e.target.value)}
          hint="Unlocks your vault. It never leaves this browser, so nobody can reset it for you; keep your Recovery Key."
        />
        <StrengthMeter password={pp} />
      </div>
      <Field name="passphraseConfirm" type="password" label={`Confirm ${newLabel.toLowerCase()}vault passphrase`} required autoComplete="new-password" />
    </div>
  );
}

/** Checks the fields of `SecretFields`; returns an error message or the two secrets. */
export function readSecrets(f: FormData): { error: string } | { password: string; passphrase: string } {
  const get = (k: string) => String(f.get(k) ?? "");
  const password = get("password");
  const passphrase = get("passphrase");
  if (password.length < 12) return { error: "Use at least 12 characters for the account password." };
  if (password !== get("confirm")) return { error: "The account passwords do not match." };
  if (passphrase.length < 12) return { error: "Use at least 12 characters for the vault passphrase." };
  if (passphrase !== get("passphraseConfirm")) return { error: "The vault passphrases do not match." };
  if (passphrase === password) return { error: "Choose a vault passphrase that is different from your account password." };
  return { password, passphrase };
}
