"use client";

import { clsx } from "clsx";
import { History, KeyRound, LifeBuoy, MonitorSmartphone, Users } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ActivityList, AuthenticatorRow, Managed, PasskeysRow, RecoveryRows, SecretsRows, SessionsRow, useSelfService } from "@/components/account-security";
import { AppShell } from "@/components/app-shell";
import { OwnFingerprint } from "@/components/key-check";
import { Badge, Card, ErrorText, PageHeader } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useCan } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { formatWith } from "@/lib/format";

interface Summary {
  user: {
    userId: string;
    email: string;
    status: "ACTIVE" | "PENDING_ACTIVATION" | "SUSPENDED";
    owner: boolean;
    createdAt: string;
    roles: { id: string; name: string }[];
    mfa: { totp: boolean; backupCodesLeft: number; passkeys: number };
    sessions: number;
    vaults: number;
  };
  policy: { mfaRequired: boolean; escrowEnabled: boolean };
}

const dateFmt = (iso: string) => formatWith(iso, { year: "numeric", month: "long", day: "numeric" });

/**
 * Your account: the own-scope half of managing people. Everything you can change about your own sign-in is here, and
 * only here: nobody else can register a passkey or set up an app for you. Administrators see the other half, for other
 * people, under Administration → Users, where your own row opens these same controls.
 */
export default function AccountPage() {
  const router = useRouter();
  const { status } = useSession();
  const self = useSelfService();
  const canSeeUsers = useCan("admin.users");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);
  const load = useCallback(async () => {
    try {
      setSummary(await api<Summary>("GET", "/account"));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load your account");
    }
  }, []);
  useEffect(() => {
    if (status === "unlocked") void load();
  }, [status, load]);

  if (status !== "unlocked") return null;
  const u = summary?.user;
  const secured = !!u && (u.mfa.totp || u.mfa.passkeys > 0);

  return (
    <AppShell>
      <PageHeader title="Your account" subtitle="Your sign-in, devices and recovery. Only you can add to them; an administrator can only reset or remove." />
      <ErrorText error={error} />

      {u && (
        <section aria-label="You" className="surface flex flex-wrap items-center gap-4 p-5">
          <span aria-hidden className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl bg-brand text-xl font-extrabold text-on-brand">
            {u.email[0]?.toUpperCase()}
          </span>
          <div className="min-w-[12rem] flex-1">
            <p className="truncate text-lg font-bold">{u.email}</p>
            <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">
              {u.owner ? <Badge tone="brand">Owner</Badge> : <Badge tone="neutral">Member</Badge>}
              {u.roles.map((r) => (
                <Badge key={r.id} tone="info">
                  {r.name}
                </Badge>
              ))}
              <span className="ml-1">Joined {dateFmt(u.createdAt)}</span>
            </p>
          </div>
          <dl className="flex w-full gap-6 text-sm sm:w-auto">
            <div>
              <dt className="text-xs text-muted">Two-step</dt>
              <dd className={clsx("font-semibold", secured ? "text-ok" : "text-warn")}>{secured ? "On" : "Off"}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Devices</dt>
              <dd className="font-semibold tabular-nums">{u.sessions}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Vaults you own</dt>
              <dd className="font-semibold tabular-nums">{u.vaults}</dd>
            </div>
          </dl>
          {canSeeUsers && (
            <Link href="/access/users" className="inline-flex items-center gap-1.5 text-sm font-semibold text-brand hover:underline">
              <Users className="h-4 w-4" aria-hidden /> Other people
            </Link>
          )}
        </section>
      )}

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        <div className="space-y-5">
          <Card title="Sign-in" icon={KeyRound}>
            <ul className="space-y-3">
              <PasskeysRow onChanged={load} />
              <AuthenticatorRow onChanged={load} />
              <SecretsRows />
            </ul>
          </Card>
          <Card title="Recovery" icon={LifeBuoy}>
            <ul className="space-y-3">
              <RecoveryRows onChanged={load} />
            </ul>
          </Card>
          <OwnFingerprint />
        </div>
        <div className="space-y-5">
          <Card title="Devices" icon={MonitorSmartphone}>
            <ul className="space-y-3">
              <SessionsRow onChanged={load} />
            </ul>
          </Card>
          <Card title="Your activity" icon={History}>
            {self.activity ? (
              <ActivityList />
            ) : (
              <div className="space-y-2 text-sm text-muted">
                <Managed />
                <p>Your organization keeps the activity log for administrators.</p>
              </div>
            )}
          </Card>
        </div>
      </div>
    </AppShell>
  );
}
