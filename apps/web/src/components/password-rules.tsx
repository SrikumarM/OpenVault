"use client";

import { passwordRules } from "@pm/validation";
import { clsx } from "clsx";
import { Check, Circle } from "lucide-react";
import { currentBranding } from "@/lib/branding";

/**
 * The password rules as a checklist that ticks off while typing. The rules are checked here, in the browser, because
 * the server never sees a password. Quiet until something is typed; a met rule turns green, an unmet one stays grey,
 * so nothing shouts at someone halfway through typing.
 */
export function PasswordChecklist({ password, email, id }: { password: string; email?: string; id?: string }) {
  const rules = passwordRules(password, email, currentBranding().passwordMinLength);
  const typed = password.length > 0;
  return (
    <ul id={id} aria-label="Password rules" className="mt-2 grid gap-1 text-xs">
      {rules.map((r) => {
        const met = typed && r.ok;
        return (
          <li key={r.key} className={clsx("flex items-start gap-1.5 transition-colors", met ? "text-ok" : "text-muted")}>
            {met ? <Check className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden /> : <Circle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />}
            <span>
              {r.label}
              <span className="sr-only">{met ? ": met" : ": not met yet"}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
