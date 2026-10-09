"use client";

import {
  createEscrowKey,
  deriveLoginAuthKey,
  issueRecoveryKey,
  openEscrowedAccountKey,
  sealAccountKeyToEscrow,
  type LoginKeys,
} from "@pm/crypto";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Card, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";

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

async function stepUp(password: string): Promise<void> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  await api("POST", "/auth/step-up", { authKey: await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams) });
}
const msg = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error && e.message === "decryption failed" ? "That Escrow Key does not open this member's copy" : "Something went wrong");

/**
 * Optional organization recovery escrow. Off unless an administrator turns it on, and a member is only included
 * if they choose to be. It lets an administrator help a member who lost both their password and Recovery Key,
 * at the cost of trusting that administrator and whoever holds the Escrow Key.
 */
export function EscrowCard({ canAdmin }: { canAdmin: boolean }) {
  const { account } = useSession();
  const [status, setStatus] = useState<Status | null>(null);
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [shown, setShown] = useState<{ title: string; secret: string; hint: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => setStatus(await api<Status>("GET", "/escrow")), []);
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

  const enroll = () =>
    run(async () => {
      if (!account || !status?.publicKey) return;
      const envelope = await sealAccountKeyToEscrow(status.publicKey, account.accountKey, status.orgId);
      await api("POST", "/escrow/enroll", { envelope });
      setNotice("You are enrolled. An administrator holding the Escrow Key can now help you regain access.");
    });

  const withdraw = () =>
    run(async () => {
      await api("DELETE", "/escrow/enroll");
      setNotice("Your copy was deleted.");
    });

  const enable = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    return run(async () => {
      await stepUp(String(f.get("password")));
      const key = await createEscrowKey();
      await api("POST", "/escrow/enable", { publicKey: key.publicKey, fingerprint: key.fingerprint });
      setShown({
        title: "Escrow Key (shown once)",
        secret: key.escrowKey,
        hint: "Store this offline, for example printed or on an encrypted drive, and never on this server. Anyone who holds it can recover enrolled members. If you lose it, disable escrow and enable it again.",
      });
    });
  };

  const disable = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    return run(async () => {
      await stepUp(String(f.get("password")));
      await api("POST", "/escrow/disable");
      setMembers([]);
      setNotice("Escrow is off and every enrolled copy was deleted.");
    });
  };

  const showMembers = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    return run(async () => {
      await stepUp(String(f.get("password")));
      setMembers((await api<{ members: MemberRow[] }>("GET", "/escrow/members")).members);
    });
  };

  const recover = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    return run(async () => {
      const userId = String(f.get("member"));
      await stepUp(String(f.get("password")));
      const { orgId, envelope } = await api<{ orgId: string; envelope: string }>("GET", `/escrow/members/${userId}/envelope`);
      const accountKey = await openEscrowedAccountKey(String(f.get("escrowKey")), envelope, orgId);
      const issued = await issueRecoveryKey(accountKey);
      await api("POST", `/escrow/members/${userId}/recovery`, { recoveryEnvelope: issued.recoveryEnvelope, recoveryAuthKey: issued.recoveryAuthKey });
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
          ? `Escrow is on. Key fingerprint: ${status.fingerprint}. Compare it with the one your administrator gave you before you enrol.`
          : "Escrow is off. Without it, a lost vault passphrase and Recovery Key mean lost data. That is the zero-knowledge guarantee."}
      </p>

      {status.enabled && (
        <div className="mb-3 space-y-2 text-sm">
          <p>
            {status.enrolled
              ? "You are enrolled."
              : "You are not enrolled. Enrolling gives an administrator who holds the Escrow Key the ability to open your account key and issue you a new Recovery Key. They could also use it to take over your account. Every use is audited and you are notified."}
          </p>
          {status.enrolled ? (
            <Button type="button" variant="ghost" onClick={withdraw}>
              Withdraw my copy
            </Button>
          ) : (
            <Button type="button" onClick={enroll}>
              Enrol me in escrow
            </Button>
          )}
        </div>
      )}

      {canAdmin && !status.enabled && (
        <form onSubmit={enable} className="space-y-3">
          <p className="text-xs text-muted">
            Enabling creates an Escrow Key in your browser. Members are asked to opt in; nobody is enrolled automatically.
          </p>
          <Field name="password" type="password" label="Confirm with account password" required autoComplete="current-password" />
          <Button type="submit">Enable escrow</Button>
        </form>
      )}

      {canAdmin && status.enabled && (
        <div className="space-y-4">
          <form onSubmit={showMembers} className="space-y-3">
            <Field name="password" type="password" label="Confirm with account password" required autoComplete="current-password" />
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
              <Field name="password" type="password" label="Confirm again with account password" required autoComplete="current-password" />
              <Button type="submit">Issue a new Recovery Key</Button>
            </form>
          )}
          <form onSubmit={disable} className="space-y-3">
            <Field name="password" type="password" label="Confirm with account password to disable" required autoComplete="current-password" />
            <Button type="submit" variant="danger">
              Disable escrow and delete all copies
            </Button>
          </form>
        </div>
      )}
    </Card>
  );
}
