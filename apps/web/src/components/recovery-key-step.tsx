"use client";

import { Check, Copy, LifeBuoy } from "lucide-react";
import { useState } from "react";
import { Button } from "./ui";

/** The Recovery Key, shown once at the end of a sign-up: the only way back in if the password is forgotten. */
export function RecoveryKeyStep({ recoveryKey, onDone }: { recoveryKey: string; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-5">
      <div>
        <span className="mb-3 grid h-11 w-11 place-items-center rounded-2xl bg-warn-soft text-warn">
          <LifeBuoy className="h-5 w-5" aria-hidden />
        </span>
        <h1 className="text-xl font-extrabold">Save your Recovery Key</h1>
        <p className="mt-1 text-sm text-muted">
          If you forget your password, this key is the only way back to your data: nobody, not even an administrator, can reset it for you. It is shown once and
          never stored on the server.
        </p>
      </div>
      <code className="block select-all break-all rounded-2xl border-2 border-dashed border-brand/40 bg-brand-soft p-4 font-mono text-sm font-semibold tracking-wide text-ink">{recoveryKey}</code>
      <Button
        type="button"
        variant="ghost"
        icon={copied ? Check : Copy}
        onClick={async () => {
          await navigator.clipboard.writeText(recoveryKey);
          setCopied(true);
        }}
      >
        {copied ? "Copied" : "Copy key"}
      </Button>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="h-4 w-4 accent-brand" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I have stored it somewhere safe
      </label>
      <Button className="w-full" disabled={!saved} onClick={onDone}>
        Continue
      </Button>
    </div>
  );
}
