"use client";

import { passwordProblem } from "@pm/validation";
import { useState } from "react";
import { PasswordChecklist } from "./password-rules";
import { StrengthMeter } from "./strength-meter";
import { Field } from "./ui";
import { currentBranding } from "@/lib/branding";

/**
 * The account password, chosen with a confirmation. It signs you in (with two-step verification) and unlocks your data
 * in this browser; only a key derived from it reaches the server. A separate vault passphrase can be added later in
 * Your account. `newLabel` ("New ") is put in front of the labels. The rules use the email typed in the same form, or
 * `email` when the form has none.
 */
export function PasswordFields({ newLabel = "", email: given }: { newLabel?: string; email?: string }) {
  const [pw, setPw] = useState("");
  const [email, setEmail] = useState(given ?? "");
  return (
    <div className="space-y-3">
      <div>
        <Field
          name="password"
          type="password"
          label={newLabel ? `${newLabel}account password` : "Account password"}
          required
          minLength={currentBranding().passwordMinLength}
          autoComplete="new-password"
          value={pw}
          aria-describedby="password-rules"
          onChange={(e) => {
            setPw(e.target.value);
            const typed = (e.currentTarget.form?.elements.namedItem("email") as HTMLInputElement | null)?.value;
            if (typed !== undefined) setEmail(typed);
          }}
          hint="It never leaves this browser; only a key derived from it reaches the server."
        />
        <StrengthMeter password={pw} />
        <PasswordChecklist id="password-rules" password={pw} email={email} />
      </div>
      <Field name="confirm" type="password" label={`Confirm ${newLabel.toLowerCase()}account password`} required autoComplete="new-password" />
    </div>
  );
}

/** Checks the fields of `PasswordFields` against the rules; returns an error message or the password. */
export function readPassword(f: FormData, email?: string): { error: string } | { password: string } {
  const password = String(f.get("password") ?? "");
  const problem = passwordProblem(password, email ?? (f.get("email") ? String(f.get("email")) : undefined), currentBranding().passwordMinLength);
  if (problem) return { error: problem };
  if (password !== String(f.get("confirm") ?? "")) return { error: "The account passwords do not match." };
  return { password };
}
