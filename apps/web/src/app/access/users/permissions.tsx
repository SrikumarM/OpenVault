"use client";

import { clsx } from "clsx";
import { Plus, SearchCheck, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useDialogs } from "@/components/dialogs";
import { Badge, Button, ErrorText, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { CANCELLED, useStepUp } from "@/lib/step-up";

interface Person {
  userId: string;
  email: string;
  owner: boolean;
  you: boolean;
  roles: { id: string; name: string }[];
}
interface Role {
  id: string;
  name: string;
  key: string | null;
}
interface Rule {
  id: string;
  permission: string;
  effect: "ALLOW" | "DENY";
  expiresAt: string | null;
}
interface Check {
  permission: string;
  decision: "ALLOWED" | "DENIED" | "STEP_UP_REQUIRED";
  reason: string;
  trace: { matchedDeny: { id?: string }[]; matchedAllow: { id?: string }[]; policy?: string };
  note?: string;
}
export type PermissionsCan = Record<"roles" | "rulesRead" | "rulesAdd" | "rulesRemove", boolean>;

/** Access to vault contents comes from sharing a vault, never from an organization rule, so those are not offered. */
const VAULT_PREFIXES = ["vault.", "folder.", "item.", "template.", "custom_field.", "sharing.", "export."];
const msg = (e: unknown) => (e instanceof ApiError && e.code === "INVALID_CREDENTIALS" ? "That is not your account password." : e instanceof ApiError ? e.message : "That did not work");
const dateFmt = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/**
 * What one person may do in the organization, in one place: their roles, any rules of their own on top (an extra
 * allow, or a deny that always wins), and a check that explains, for any permission, whether they have it and why.
 */
export function PermissionsSection({ u, can, onChanged }: { u: Person; can: PermissionsCan; onChanged: () => Promise<void> }) {
  const { toast } = useDialogs();
  const { run } = useStepUp();
  const [roles, setRoles] = useState<Role[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set(u.roles.map((r) => r.id)));
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [check, setCheck] = useState<Check | null>(null);
  const [error, setError] = useState<string | null>(null);
  const self = u.you;

  useEffect(() => setPicked(new Set(u.roles.map((r) => r.id))), [u.roles]);
  useEffect(() => {
    // The role names also explain a check ("through the Auditor role"); people who cannot see roles just get "a role".
    api<{ roles: Role[] }>("GET", "/roles").then((r) => setRoles(r.roles), () => setRoles(null));
  }, []);
  const loadRules = useCallback(async () => {
    if (!can.rulesRead) return;
    try {
      setRules((await api<{ grants: (Rule & { scopeType: string })[] }>("GET", `/authz/grants?userId=${u.userId}`)).grants.filter((g) => g.scopeType === "organization"));
    } catch {
      setRules(null);
    }
  }, [can.rulesRead, u.userId]);
  useEffect(() => {
    void loadRules();
    if (can.rulesRead) api<{ permissions: { key: string }[] }>("GET", "/authz/permissions").then((r) => setPermissions(r.permissions.map((p) => p.key).filter((k) => !VAULT_PREFIXES.some((x) => k.startsWith(x)))), () => undefined);
  }, [loadRules, can.rulesRead]);

  const assignable = (roles ?? []).filter((r) => r.key !== "member");
  const roleName = (id?: string) => (id?.startsWith("role:") ? roles?.find((r) => `role:${r.id}` === id)?.name : undefined);

  /** "Are you sure?" (with the account password in the same dialog when it is due), then the change. False if cancelled. */
  async function confirmed(action: () => Promise<unknown>, title: string, confirmLabel: string, destructive?: boolean): Promise<boolean> {
    return (await run(action, { confirm: true, title, confirmLabel, destructive })) !== CANCELLED;
  }

  async function saveRoles() {
    setError(null);
    try {
      if (!(await confirmed(() => api("PUT", `/members/${u.userId}/roles`, { roleIds: [...picked] }), `Change the roles of ${u.email}?`, "Save roles"))) return;
      toast(`Updated the roles of ${u.email}.`);
      await onChanged();
    } catch (e) {
      setError(msg(e));
    }
  }

  async function addRule(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const permission = String(f.get("permission"));
    const effect = String(f.get("effect")) as Rule["effect"];
    const expires = String(f.get("expires") ?? "");
    setError(null);
    try {
      const body = { userId: u.userId, permission, effect, scopeType: "organization", ...(expires ? { expiresAt: new Date(`${expires}T23:59:59`).toISOString() } : {}) };
      if (!(await confirmed(() => api("POST", "/authz/grants", body), `${effect === "DENY" ? "Deny" : "Allow"} ${permission} for ${u.email}?`, "Add rule"))) return;
      setAdding(false);
      setCheck(null);
      await loadRules();
    } catch (err) {
      setError(msg(err));
    }
  }

  async function removeRule(r: Rule) {
    setError(null);
    try {
      if (!(await confirmed(() => api("DELETE", `/authz/grants/${r.id}`), `Remove the rule ${r.effect === "DENY" ? "denying" : "allowing"} ${r.permission}?`, "Remove rule", true))) return;
      setCheck(null);
      await loadRules();
    } catch (err) {
      setError(msg(err));
    }
  }

  async function runCheck(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const permission = String(new FormData(e.currentTarget).get("permission"));
    setError(null);
    try {
      setCheck({ permission, ...(await api<Omit<Check, "permission">>("POST", "/authz/simulate", { userId: u.userId, permission })) });
    } catch (err) {
      setError(msg(err));
    }
  }

  /** The answer of a check, in words: yes or no, and which role, rule or ownership decided it. */
  function explain(c: Check): { tone: "ok" | "warn" | "danger"; text: string } {
    const source = (id?: string) => {
      if (id === undefined) return "as an owner";
      if (!id.startsWith("role:")) return "by a rule of their own";
      const name = roleName(id);
      return name ? `through the ${name} role` : "through a role";
    };
    const sources = [...new Set(c.trace.matchedAllow.map((g) => source(g.id)))];
    const via = sources.length ? ` ${sources.join(" and ")}` : "";
    if (c.decision === "ALLOWED") return { tone: "ok", text: `Allowed${via}.` };
    if (c.decision === "STEP_UP_REQUIRED") return { tone: "ok", text: `Allowed${via}, after they confirm their password.` };
    if (c.trace.matchedDeny.length) return { tone: "danger", text: "Denied by a rule of their own. A deny always wins over roles." };
    if (c.trace.policy) return { tone: "warn", text: `Not allowed by an organization policy (${c.reason.replace(/^policy: /, "")}).` };
    if (c.note) return { tone: "warn", text: c.note };
    return { tone: "warn", text: "Not allowed: no role or rule gives it." };
  }

  const select = clsx(inputClass, "py-2");
  return (
    <section aria-label="Permissions" className="space-y-4 border-t border-line pt-5">
      <h3 className="text-[15px] font-bold">Permissions</h3>
      <ErrorText error={error} />

      {/* roles */}
      <div className="space-y-2">
        <h4 className="text-[13px] font-semibold">Roles</h4>
        {u.owner ? (
          <p className="text-sm text-muted">Owners have every organization permission; roles add nothing. A deny rule below still applies.</p>
        ) : can.roles && !self && roles ? (
          <>
            <p className="text-xs text-muted">Everyone has the Member role. Roles never give access to vault contents.</p>
            {assignable.map((r) => (
              <label key={r.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-brand"
                  checked={picked.has(r.id)}
                  onChange={(e) => {
                    const n = new Set(picked);
                    if (e.target.checked) n.add(r.id);
                    else n.delete(r.id);
                    setPicked(n);
                  }}
                />
                {r.name}
              </label>
            ))}
            <Button size="sm" variant="ghost" onClick={() => void saveRoles()}>
              Save roles
            </Button>
          </>
        ) : (
          <p className="flex flex-wrap gap-1.5">
            <Badge tone="neutral">Member</Badge>
            {u.roles.map((r) => (
              <Badge key={r.id} tone="info">
                {r.name}
              </Badge>
            ))}
          </p>
        )}
        {self && !u.owner && <p className="text-xs text-muted">Nobody changes their own roles or rules. Ask another administrator.</p>}
      </div>

      {/* their own rules */}
      {can.rulesRead && (
        <div className="space-y-2">
          <h4 className="text-[13px] font-semibold">Extra rules</h4>
          <p className="text-xs text-muted">Rules for {self ? "you" : "this person"} only, on top of roles: an extra permission, or a deny that always wins.</p>
          {rules === null ? (
            <p className="text-sm text-muted">Could not load their rules.</p>
          ) : rules.length === 0 ? (
            <p className="text-sm text-muted">None.</p>
          ) : (
            <ul aria-label="Extra rules" className="divide-y divide-line rounded-xl bg-raised/60 px-3">
              {rules.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                  <Badge tone={r.effect === "DENY" ? "danger" : "ok"}>{r.effect === "DENY" ? "Deny" : "Allow"}</Badge>
                  <code className="min-w-0 flex-1 truncate font-mono text-xs">{r.permission}</code>
                  <span className="text-xs text-muted">{r.expiresAt ? `until ${dateFmt(r.expiresAt)}` : "no end date"}</span>
                  {can.rulesRemove && !self && (
                    <button type="button" onClick={() => void removeRule(r)} aria-label={`Remove the rule for ${r.permission}`} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-danger-soft hover:text-danger">
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {can.rulesAdd &&
            !self &&
            (adding ? (
              <form onSubmit={addRule} aria-label="Add a rule" className="space-y-3 rounded-xl p-3 ring-1 ring-line">
                <label className="block space-y-1.5 text-sm">
                  <span className="text-[13px] font-semibold">Permission</span>
                  <select name="permission" required className={select}>
                    {permissions.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </label>
                <fieldset className="flex flex-wrap gap-4 text-sm">
                  <legend className="mb-1.5 text-[13px] font-semibold">Effect</legend>
                  <label className="flex items-center gap-2">
                    <input type="radio" name="effect" value="ALLOW" defaultChecked className="accent-brand" /> Allow
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="radio" name="effect" value="DENY" className="accent-brand" /> Deny (always wins)
                  </label>
                </fieldset>
                <label className="block space-y-1.5 text-sm">
                  <span className="text-[13px] font-semibold">Ends on (optional)</span>
                  <input name="expires" type="date" className={select} />
                </label>
                <div className="flex justify-end gap-2">
                  <Button type="button" size="sm" variant="ghost" onClick={() => setAdding(false)}>
                    Cancel
                  </Button>
                  <Button type="submit" size="sm">
                    Add rule
                  </Button>
                </div>
              </form>
            ) : (
              <Button size="sm" variant="ghost" icon={Plus} onClick={() => setAdding(true)}>
                Add a rule
              </Button>
            ))}
        </div>
      )}

      {/* check access */}
      {can.rulesRead && (
        <div className="space-y-2">
          <h4 className="text-[13px] font-semibold">Check access</h4>
          <form onSubmit={runCheck} className="flex flex-wrap items-end gap-2">
            <label className="min-w-0 flex-1 space-y-1.5 text-sm">
              <span className="block text-xs text-muted">Could {self ? "you" : "they"} use…</span>
              <select name="permission" aria-label="Permission to check" className={select} onChange={() => setCheck(null)}>
                {permissions.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <Button type="submit" variant="ghost" icon={SearchCheck}>
              Check
            </Button>
          </form>
          {check && (
            <div role="status" className="space-y-1.5 text-sm">
              {(() => {
                const { tone, text } = explain(check);
                return (
                  <p className="flex flex-wrap items-center gap-2">
                    <code className="font-mono text-xs">{check.permission}</code>
                    <Badge tone={tone}>{tone === "ok" ? "Yes" : "No"}</Badge>
                    <span>{text}</span>
                  </p>
                );
              })()}
              <details className="text-xs">
                <summary className="cursor-pointer font-semibold text-muted hover:text-ink">Show details</summary>
                <pre className="mt-1.5 overflow-x-auto rounded-lg bg-raised p-3 font-mono ring-1 ring-line">{JSON.stringify({ decision: check.decision, reason: check.reason, trace: check.trace }, null, 2)}</pre>
              </details>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
