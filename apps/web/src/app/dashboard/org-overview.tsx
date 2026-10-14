"use client";

import { Fingerprint, LogIn, ShieldAlert, ShieldCheck, UserPlus, Users, Wifi } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ErrorText, Spinner } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { Tile } from "./tile";
import { formatTime } from "@/lib/format";
import { TimeZoneTag } from "@/components/time-zone";
import { useCan } from "@/lib/manifest";

interface Overview {
  generatedAt: string;
  people: { total: number; active: number; notJoined: number; suspended: number; owners: number };
  connection: { onlineNow: number; signedIn24h: number; neverSignedIn: number };
  twoStep: { both: number; appOnly: number; passkeyOnly: number; none: number };
  escrowEnrolled: number;
  invitations: { open: number; expired: number };
  temporaryPasswords: { pending: number; expired: number };
  roles: { id: string; name: string; members: number }[];
  content: { vaults: number; items: number; sharedVaults: number; vaultMemberships: number; folderItemShares: number };
  signIns: { failed24h: number; denied24h: number } | null;
}

const n = (x: number, one: string, many: string) => `${x} ${x === 1 ? one : many}`;

/**
 * The organization in figures, for people who may see the people list. Counts only: nothing here comes from inside a
 * vault, which stays unreadable to administrators.
 */
export function OrgOverview() {
  // The figures need dashboard.view.org; the lists behind them need their own pages (ADR-016).
  const users = useCan("admin.users");
  const audit = useCan("admin.audit");
  const [o, setO] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Overview>("GET", "/admin/overview").then(setO, (e) => setError(e instanceof ApiError ? e.message : "Could not load the organization's figures"));
  }, []);

  if (error) return <ErrorText error={error} />;
  if (!o)
    return (
      <p className="flex items-center gap-2 text-sm text-muted">
        <Spinner className="h-4 w-4" /> Counting…
      </p>
    );

  const active = o.people.active;
  const covered = o.twoStep.both + o.twoStep.appOnly + o.twoStep.passkeyOnly;
  const twoStep = [
    { label: "App and passkey", value: o.twoStep.both, cls: "bg-ok" },
    { label: "Authenticator app", value: o.twoStep.appOnly, cls: "bg-ok/70" },
    { label: "Passkey", value: o.twoStep.passkeyOnly, cls: "bg-ok/45" },
    { label: "None", value: o.twoStep.none, cls: "bg-line" },
  ];
  const maxRole = Math.max(1, ...o.roles.map((r) => r.members));

  return (
    <div className="space-y-4">
      <section aria-label="People" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Tile href={users ? "/access/users?show=all" : undefined} label="People" value={o.people.total} foot={`${o.people.active} active, ${n(o.people.owners, "owner", "owners")}`} icon={Users} tone="bg-brand-soft text-brand" />
        <Tile href={users ? "/access/users?show=online" : undefined} label="Online now" value={o.connection.onlineNow} foot={`${n(o.connection.signedIn24h, "person", "people")} signed in during the last 24 hours`} icon={Wifi} tone="bg-ok-soft text-ok" />
        <Tile
          href={users ? "/access/users?show=pending" : undefined}
          label="Not joined yet"
          value={o.people.notJoined + o.invitations.open}
          foot={`${n(o.invitations.open, "invitation", "invitations")} open, ${n(o.temporaryPasswords.pending, "temporary password", "temporary passwords")} waiting${o.invitations.expired + o.temporaryPasswords.expired ? `, ${o.invitations.expired + o.temporaryPasswords.expired} expired` : ""}`}
          icon={UserPlus}
          tone="bg-info-soft text-info"
        />
        <Tile href={users ? "/access/users?show=suspended" : undefined} label="Suspended" value={o.people.suspended} foot={o.connection.neverSignedIn ? `${n(o.connection.neverSignedIn, "active person has", "active people have")} never signed in` : "Everyone active has signed in"} icon={LogIn} tone="bg-warn-soft text-warn" />
      </section>

      <div className="grid gap-4 xl:grid-cols-3">
        <section aria-labelledby="org-2fa" className="surface p-5 xl:col-span-2">
          <div className="mb-4 flex flex-wrap items-baseline justify-between gap-3">
            <h2 id="org-2fa" className="flex items-center gap-2 text-[17px] font-bold">
              <ShieldCheck className="h-[18px] w-[18px] text-ok" aria-hidden /> Two-step verification
            </h2>
            <p className="text-xs text-muted">
              {covered} of {active} active {active === 1 ? "person" : "people"} use it
            </p>
          </div>
          {/* one bar, split by method; every part is also named and counted below, so colour is never the only cue */}
          <div className="flex h-3 gap-0.5 overflow-hidden rounded-full bg-raised" role="img" aria-label={twoStep.map((t) => `${t.label}: ${t.value}`).join(", ")}>
            {twoStep.map((t) => t.value > 0 && <span key={t.label} className={t.cls} style={{ width: `${(t.value / Math.max(1, active)) * 100}%` }} />)}
          </div>
          <ul className="mt-3 grid gap-2 text-sm sm:grid-cols-4">
            {twoStep.map((t) => (
              <li key={t.label} className="flex items-center gap-2">
                <span aria-hidden className={`h-2.5 w-2.5 rounded-full ${t.cls}`} />
                <span className="text-muted">{t.label}</span>
                <span className="ml-auto font-semibold tabular-nums">{t.value}</span>
              </li>
            ))}
          </ul>
          {o.twoStep.none > 0 && (
            <p className="mt-4 text-xs text-muted">
              People without it are asked to set it up at their next sign-in when your organization requires it.{" "}
              {users && (
                <Link href="/access/users" className="font-semibold text-brand hover:underline">
                  See them in Users
                </Link>
              )}
            </p>
          )}
        </section>

        <section aria-labelledby="org-roles" className="surface p-5">
          <h2 id="org-roles" className="mb-4 text-[17px] font-bold">
            People per role
          </h2>
          <ul className="space-y-3">
            {o.roles.map((r) => (
              <li key={r.id}>
                <div className="mb-1 flex items-baseline justify-between gap-3 text-sm">
                  <span className="truncate font-medium">{r.name}</span>
                  <span className="tabular-nums text-muted">{r.members}</span>
                </div>
                <div className="h-2 rounded-full bg-raised">
                  <div className="h-2 rounded-full bg-brand" style={{ width: `${(r.members / maxRole) * 100}%` }} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <section aria-labelledby="org-content" className="surface p-5 xl:col-span-2">
          <h2 id="org-content" className="mb-1 text-[17px] font-bold">
            Vaults and sharing
          </h2>
          <p className="mb-4 text-xs text-muted">How many, never what is in them.</p>
          <dl className="grid gap-3 sm:grid-cols-3">
            {(
              [
                ["Vaults", o.content.vaults],
                ["Items", o.content.items],
                ["Shared vaults", o.content.sharedVaults],
                ["People given a shared vault", o.content.vaultMemberships],
                ["Shared folders and items", o.content.folderItemShares],
                ["In recovery escrow", o.escrowEnrolled],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="rounded-xl bg-raised/60 px-4 py-3">
                <dt className="text-xs text-muted">{label}</dt>
                <dd className="mt-0.5 text-xl font-bold tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section aria-labelledby="org-signins" className="surface p-5">
          <h2 id="org-signins" className="mb-4 flex items-center gap-2 text-[17px] font-bold">
            <Fingerprint className="h-[18px] w-[18px] text-muted" aria-hidden /> Sign-ins, last 24 hours
          </h2>
          {o.signIns ? (
            <dl className="space-y-3 text-sm">
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted">Wrong password or code</dt>
                <dd className="text-xl font-bold tabular-nums">{o.signIns.failed24h}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted">Turned away (suspended)</dt>
                <dd className="text-xl font-bold tabular-nums">{o.signIns.denied24h}</dd>
              </div>
              {o.signIns.failed24h > 10 && (
                <p className="flex items-start gap-2 rounded-xl bg-warn-soft p-3 text-xs">
                  <ShieldAlert className="mt-px h-4 w-4 shrink-0 text-warn" aria-hidden /> More failures than usual. Check the audit log for where they came from.
                </p>
              )}
              {audit && (
                <Link href="/audit?action=auth.login&outcome=failure" className="inline-block text-sm font-semibold text-brand hover:underline">
                  See them in the audit log
                </Link>
              )}
            </dl>
          ) : (
            <p className="text-sm text-muted">Shown to people who may read the audit log.</p>
          )}
        </section>
      </div>
      <p className="text-xs text-muted">Counted at {formatTime(o.generatedAt)} <TimeZoneTag at={o.generatedAt} />. "Online now" means the app was open in the last 5 minutes.</p>
    </div>
  );
}
