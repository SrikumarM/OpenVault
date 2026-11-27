"use client";

import { createEscrowKey, fingerprint, fromB64u, issueRecoveryKey, openEscrowedAccountKey } from "@pm/crypto";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Card, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { CANCELLED, useStepUp } from "@/lib/step-up";

interface Status {
  orgId: string;
  enabled: boolean;
  publicKey: string | null;
  fingerprint: string | null;
  enrolled: boolean;
}
interface MemberRow {
  userId: string;
  email: string;
  enrolled: boolean;
}

const msg = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error && e.message === "decryption failed" ? "That Escrow Key does not open this member's copy" : "Something went wrong");

/**
 * Optional organization recovery escrow, the administrator's side (any scope). Off unless an owner turns it on, and a
 * member is only included if they choose to be, in Your account (own scope). It lets an owner help a member who lost
 * both their password and Recovery Key, at the cost of trusting that owner and whoever holds the Escrow Key.
 */
export function EscrowAdminCard() {
  const { run: confirmed } = useStepUp();
  const [status, setStatus] = useState<Status | null>(null);
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [shown, setShown] = useState<{ title: string; secret: string; hint: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // the fingerprint of the key the server serves now, worked out here rather than taken from the server's label
  const load = useCallback(async () => {
    const s = await api<Status>("GET", "/escrow");
    setStatus({ ...s, fingerprint: s.publicKey ? await fingerprint(fromB64u(s.publicKey)) : null });
  }, []);
  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  if (!status) return null;

  async function run(fn: () => Promise<void>) {
    setError(null);
    setNotice(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(msg(err));
    }
  }

  // The account password is asked in a popup only when the server wants it (once per five minutes).
  const enable = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    return run(async () => {
      const key = await createEscrowKey();
      if ((await confirmed(() => api("POST", "/escrow/enable", { publicKey: key.publicKey, fingerprint: key.fingerprint }))) === CANCELLED) return;
      setShown({
        title: "Escrow Key (shown once)",
        secret: key.escrowKey,
        hint: `Its fingerprint is ${key.fingerprint}. Write it down with the key and give it to members so they can check it before they join (in Your account → Recovery). Store this offline, for example printed or on an encrypted drive, and never on this server. Anyone who holds it can recover enrolled members. If you lose it, disable escrow and enable it again.`,
      });
    });
  };

  const disable = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    return run(async () => {
      const done = await confirmed(() => api("POST", "/escrow/disable"), {
        confirm: true,
        destructive: true,
        title: "Disable escrow?",
        message: "Every enrolled copy is deleted. Members who lose their password and Recovery Key can no longer be helped.",
        confirmLabel: "Disable escrow",
      });
      if (done === CANCELLED) return;
      setMembers([]);
      setNotice("Escrow is off and every enrolled copy was deleted.");
    });
  };

  const showMembers = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    return run(async () => {
      const r = await confirmed(() => api<{ members: MemberRow[] }>("GET", "/escrow/members"));
      if (r !== CANCELLED) setMembers(r.members);
    });
  };

  const recover = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    return run(async () => {
      const userId = String(f.get("member"));
      const got = await confirmed(() => api<{ orgId: string; envelope: string }>("GET", `/escrow/members/${userId}/envelope`));
      if (got === CANCELLED) return;
      const accountKey = await openEscrowedAccountKey(String(f.get("escrowKey")), got.envelope, got.orgId);
      const issued = await issueRecoveryKey(accountKey);
      const sent = await confirmed(() => api("POST", `/escrow/members/${userId}/recovery`, { recoveryEnvelope: issued.recoveryEnvelope, recoveryAuthKey: issued.recoveryAuthKey }));
      if (sent === CANCELLED) return;
      setShown({
        title: "New Recovery Key for the member (shown once)",
        secret: issued.recoveryKey,
        hint: "Give this to the member through a channel you trust. They enter it on the Recover page and choose a new account password and vault passphrase. Their previous Recovery Key no longer works, and they have been notified.",
      });
    });
  };

  return (
    <Card title="Organization recovery escrow">
      <ErrorText error={error} />
      {notice && (
        <p role="status" className="mb-2 text-sm">
          {notice}
        </p>
      )}
      {shown && (
        <div role="alert" className="mb-3 space-y-1 rounded-xl border border-warn/40 bg-warn-soft p-4 text-sm">
          <p className="font-medium">{shown.title}</p>
          <code className="block break-all rounded-lg bg-panel p-2 font-mono text-xs">{shown.secret}</code>
          <p className="text-muted">{shown.hint}</p>
          <Button type="button" variant="ghost" onClick={() => setShown(null)}>
            I stored it
          </Button>
        </div>
      )}

      <p className="mb-3 text-sm text-muted">
        {status.enabled
          ? `Escrow is on. Give members the fingerprint shown with the Escrow Key when escrow was enabled, not one read from this page. The key this server hands out now has fingerprint ${status.fingerprint}; if that differs from your record, the key was replaced, so disable escrow.`
          : "Escrow is off. Without it, a lost vault passphrase and Recovery Key mean lost data. That is the zero-knowledge guarantee."}
      </p>

      {!status.enabled && (
        <form onSubmit={enable} className="space-y-3">
          <p className="text-xs text-muted">
            Enabling creates an Escrow Key in your browser. Members are asked to opt in; nobody is enrolled automatically.
          </p>
          <Button type="submit">Enable escrow</Button>
        </form>
      )}

      {status.enabled && (
        <div className="space-y-4">
          <form onSubmit={showMembers} className="space-y-3">
            <Button type="submit" variant="ghost">
              Show enrolled members
            </Button>
          </form>
          {members.length > 0 && (
            <form onSubmit={recover} className="space-y-3">
              <label className="block space-y-1 text-sm">
                <span className="font-medium">Member</span>
                <select name="member" className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm shadow-sm transition hover:border-brand/40 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15" required>
                  {members
                    .filter((m) => m.enrolled)
                    .map((m) => (
                      <option key={m.userId} value={m.userId}>
                        {m.email}
                      </option>
                    ))}
                </select>
              </label>
              <Field name="escrowKey" type="password" label="Escrow Key" required autoComplete="off" />
              <Button type="submit">Issue a new Recovery Key</Button>
            </form>
          )}
          <form onSubmit={disable} className="space-y-3">
            <Button type="submit" variant="danger">
              Disable escrow and delete all copies
            </Button>
          </form>
        </div>
      )}
    </Card>
  );
}
