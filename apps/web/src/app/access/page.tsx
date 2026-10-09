"use client";

import { deriveLoginAuthKey, type LoginKeys } from "@pm/crypto";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { AppShell } from "@/components/app-shell";
import { Button, Card, ErrorText, Field, Notice, PageHeader } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useDialogs } from "@/components/dialogs";
import { useSession } from "@/lib/session";

interface Member {
  userId: string;
  email: string;
  owner: boolean;
  suspended: boolean;
}
interface Grant {
  id: string;
  userId: string;
  permission: string;
  effect: "ALLOW" | "DENY";
  scopeType: string;
  expiresAt: string | null;
}
interface Perm {
  key: string;
  risk: "L" | "M" | "H" | "C";
}
interface Sim {
  decision: string;
  reason: string;
  trace: unknown[];
  note?: string;
}

const RISK: Record<string, string> = { L: "low", M: "medium", H: "high", C: "critical" };
/** Vault content permissions come from sharing, so they are not offered as organization grants. */
const VAULT_PREFIXES = ["vault.", "folder.", "item.", "template.", "custom_field.", "sharing.", "export."];
const msg = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong");

export default function Access() {
  const router = useRouter();
  const { status } = useSession();
  const [members, setMembers] = useState<Member[]>([]);
  const [perms, setPerms] = useState<Perm[]>([]);
  const { prompt: askText } = useDialogs();
  const [grants, setGrants] = useState<Grant[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [sim, setSim] = useState<Sim | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  const loadGrants = useCallback(async (userId: string) => {
    if (!userId) return setGrants([]);
    setGrants((await api<{ grants: Grant[] }>("GET", `/authz/grants?userId=${userId}`)).grants);
  }, []);

  useEffect(() => {
    if (status !== "unlocked") return;
    Promise.all([api<{ members: Member[] }>("GET", "/authz/members"), api<{ permissions: Perm[] }>("GET", "/authz/permissions")])
      .then(([m, p]) => {
        setMembers(m.members);
        setPerms(p.permissions);
        setSelected(m.members[0]?.userId ?? "");
      })
      .catch(() => setDenied(true));
  }, [status]);
  useEffect(() => {
    if (selected) loadGrants(selected).catch(() => setError("Could not load grants"));
  }, [selected, loadGrants]);

  async function stepUp(password: string) {
    const keys = await api<LoginKeys>("GET", "/auth/keys");
    await api("POST", "/auth/step-up", { authKey: await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams) });
  }

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    try {
      await stepUp(String(f.get("password")));
      const expires = String(f.get("expires") ?? "");
      await api("POST", "/authz/grants", {
        userId: selected,
        permission: String(f.get("permission")),
        effect: String(f.get("effect")),
        scopeType: "organization",
        ...(expires ? { expiresAt: new Date(`${expires}T23:59:59`).toISOString() } : {}),
      });
      await loadGrants(selected);
    } catch (err) {
      setError(msg(err));
    }
  }

  async function revoke(g: Grant) {
    const password = await askText({ title: "Remove this rule?", label: "Account password", type: "password", confirmLabel: "Remove rule", destructive: true });
    if (!password) return;
    setError(null);
    try {
      await stepUp(password);
      await api("DELETE", `/authz/grants/${g.id}`);
      await loadGrants(selected);
    } catch (err) {
      setError(msg(err));
    }
  }

  async function simulate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    try {
      setSim(await api<Sim>("POST", "/authz/simulate", { userId: selected, permission: String(f.get("permission")) }));
    } catch (err) {
      setError(msg(err));
    }
  }

  if (status !== "unlocked") return null;
  const adminPerms = perms.filter((p) => !VAULT_PREFIXES.some((x) => p.key.startsWith(x)));
  const email = (id: string) => members.find((m) => m.userId === id)?.email ?? id;

  return (
    <AppShell>
      <PageHeader title="Access control" subtitle="Who may do what in your organization. Every change needs your account password." />
      <ErrorText error={error} />
      {denied ? (
        <p className="text-sm">You do not have permission to manage access.</p>
      ) : (
        <>
          <Card>
            <label className="block space-y-1 text-sm">
              <span className="font-medium">Member</span>
              <select aria-label="Member" value={selected} onChange={(e) => setSelected(e.target.value)} className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm shadow-sm transition hover:border-brand/40 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15">
                {members.map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {m.email}
                    {m.owner ? " (owner)" : ""}
                  </option>
                ))}
              </select>
            </label>
          </Card>

          <Card title="Rules">
            <ul className="space-y-1 text-sm">
              {grants.length === 0 && <li className="text-muted">No individual rules. Owners hold administrative permissions by role; everyone else has none by default.</li>}
              {grants.map((g) => (
                <li key={g.id} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate">
                    <strong className={g.effect === "DENY" ? "text-danger" : "text-ok"}>{g.effect}</strong> {g.permission}{" "}
                    <span className="text-muted">
                      on {g.scopeType}
                      {g.expiresAt ? `, until ${new Date(g.expiresAt).toLocaleDateString()}` : ""}
                    </span>
                  </span>
                  <Button variant="ghost" onClick={() => revoke(g)}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          </Card>

          <Card title={`Add a rule for ${email(selected)}`}>
            <form onSubmit={add} className="space-y-3">
              <div className="flex flex-wrap gap-3">
                <label className="space-y-1 text-sm">
                  <span className="block font-medium">Permission</span>
                  <select name="permission" aria-label="Permission" className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm shadow-sm transition hover:border-brand/40 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15">
                    {adminPerms.map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.key} ({RISK[p.risk]})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1 text-sm">
                  <span className="block font-medium">Effect</span>
                  <select name="effect" aria-label="Effect" className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm shadow-sm transition hover:border-brand/40 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15">
                    <option value="ALLOW">Allow</option>
                    <option value="DENY">Deny (always wins)</option>
                  </select>
                </label>
                <label className="space-y-1 text-sm">
                  <span className="block font-medium">Expires (optional)</span>
                  <input name="expires" type="date" className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm shadow-sm transition hover:border-brand/40 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15" />
                </label>
              </div>
              <Field name="password" type="password" label="Confirm with account password" required autoComplete="current-password" />
              <Button type="submit">Add rule</Button>
            </form>
          </Card>

          <Card title="Simulator">
            <form onSubmit={simulate} className="flex flex-wrap items-end gap-3">
              <label className="space-y-1 text-sm">
                <span className="block font-medium">Could {email(selected)} use…</span>
                <select name="permission" aria-label="Simulate permission" className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm shadow-sm transition hover:border-brand/40 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15">
                  {adminPerms.map((p) => (
                    <option key={p.key} value={p.key}>
                      {p.key}
                    </option>
                  ))}
                </select>
              </label>
              <Button type="submit">Check</Button>
            </form>
            {sim && (
              <div role="status" className="mt-3 space-y-1 text-sm">
                <p>
                  <strong>{sim.decision}</strong> — {sim.reason}
                </p>
                {sim.note && <p className="text-muted">{sim.note}</p>}
                <pre className="overflow-x-auto rounded-lg border border-line bg-raised p-3 font-mono text-xs">{JSON.stringify(sim.trace, null, 2)}</pre>
              </div>
            )}
          </Card>
        </>
      )}
    </AppShell>
  );
}
