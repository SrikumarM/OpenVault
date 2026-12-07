"use client";

import { issueRecoveryKey, openEscrowedAccountKey } from "@pm/crypto";
import { Check, Copy, KeyRound, ShieldAlert } from "lucide-react";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { Modal } from "@/components/modal";
import { Button, ErrorText, Field, Notice } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { withBase } from "@/lib/base-path";
import { CANCELLED, useStepUp } from "@/lib/step-up";

const msg = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error && e.message === "decryption failed" ? "That Escrow Key does not open their copy. Check it and try again." : "That did not work";

/**
 * Resetting someone's password. Their password never reaches the server and is what unlocks their data, so nobody can
 * set a new one for them. What can be done:
 *
 * - they joined recovery escrow: the Escrow Key opens their copy of their Account Key here, in this browser, and a new
 *   Recovery Key is made for them; they choose a new password with it on "Forgot your password", and keep their data;
 * - otherwise: they use their own Recovery Key on that page.
 */
export function ResetPasswordDialog({ person, onClose }: { person: { userId: string; email: string; escrowEnrolled: boolean }; onClose: () => void }) {
  const { run } = useStepUp();
  const [escrowOn, setEscrowOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    api<{ enabled: boolean }>("GET", "/escrow").then((r) => setEscrowOn(r.enabled), () => setEscrowOn(false));
  }, []);
  const recoverUrl = typeof window === "undefined" ? withBase("/recover") : `${window.location.origin}${withBase("/recover")}`;

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const escrowKey = String(new FormData(e.currentTarget).get("escrowKey") ?? "").trim();
    setBusy(true);
    setError(null);
    try {
      const got = await run(() => api<{ orgId: string; envelope: string }>("GET", `/escrow/members/${person.userId}/envelope`), {
        confirm: true,
        title: `Reset the password of ${person.email}?`,
        message: "A new Recovery Key is made for them; their old one stops working, and they are told by email if it is set up. Their data stays as it is.",
        confirmLabel: "Make a new Recovery Key",
      });
      if (got === CANCELLED) return;
      const accountKey = await openEscrowedAccountKey(escrowKey, got.envelope, got.orgId);
      const next = await issueRecoveryKey(accountKey);
      const sent = await run(() => api("POST", `/escrow/members/${person.userId}/recovery`, { recoveryEnvelope: next.recoveryEnvelope, recoveryAuthKey: next.recoveryAuthKey }));
      if (sent === CANCELLED) return;
      setIssued(next.recoveryKey);
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`Reset the password of ${person.email}`} size="sm" onClose={onClose}>
      {issued ? (
        <div className="space-y-4">
          <Notice tone="ok">A new Recovery Key was made. Their old one no longer works.</Notice>
          <div className="space-y-1.5">
            <span className="text-[13px] font-semibold">New Recovery Key (shown once)</span>
            <div className="flex items-center gap-2">
              <code aria-label="New Recovery Key" className="min-w-0 flex-1 break-all rounded-xl bg-raised px-3 py-2.5 font-mono text-sm ring-1 ring-line">
                {issued}
              </code>
              <Button
                size="sm"
                variant="ghost"
                icon={copied ? Check : Copy}
                onClick={async () => {
                  await navigator.clipboard.writeText(issued);
                  setCopied(true);
                }}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
          </div>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
            <li>Give them this key through a channel you trust (in person, or a call), never in the same message as the link.</li>
            <li>
              They open <span className="font-mono text-ink">{recoverUrl}</span> (&ldquo;Forgot your password&rdquo; on the sign-in page), enter their email and this key, and choose a new
              password.
            </li>
            <li>Their vaults and items stay as they were.</li>
          </ol>
          <div className="flex justify-end">
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      ) : escrowOn === null ? (
        <p className="text-sm text-muted">Checking how this account can be recovered…</p>
      ) : person.escrowEnrolled && escrowOn ? (
        <form onSubmit={submit} className="space-y-4">
          <p className="text-sm text-muted">
            They joined the organization&apos;s recovery escrow. With the Escrow Key, a new Recovery Key is made for them in this browser; they then choose a new password with it, and keep
            all their data. Nobody but them ever knows the new password.
          </p>
          <Field name="escrowKey" type="password" label="Escrow Key" required autoComplete="off" hint="The key shown once when escrow was turned on. It never leaves this browser." />
          <ErrorText error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" icon={KeyRound} loading={busy}>
              Make a new Recovery Key
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-4 text-sm">
          <p className="flex gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />
            <span>
              Their password is what unlocks their data and it never reaches the server, so it cannot be reset from here
              {escrowOn ? " (they have not joined recovery escrow)." : " (the organization's recovery escrow is off)."}
            </span>
          </p>
          <div className="space-y-1.5 rounded-xl bg-raised/60 p-3">
            <p className="font-semibold">What they can do</p>
            <p className="text-muted">
              Use their own Recovery Key: &ldquo;Forgot your password&rdquo; on the sign-in page (<span className="font-mono text-ink">{recoverUrl}</span>), then choose a new password. Their data
              stays.
            </p>
          </div>
          <p className="text-muted">
            For next time:{" "}
            {escrowOn ? (
              "ask them to join recovery escrow in Your account, so an administrator can help."
            ) : (
              <>
                turn on recovery escrow in{" "}
                <Link href="/settings?section=organization" className="font-semibold text-brand hover:underline">
                  Settings → Organization
                </Link>
                , and ask people to join it.
              </>
            )}
          </p>
          <div className="flex justify-end">
            <Button onClick={onClose}>Close</Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
