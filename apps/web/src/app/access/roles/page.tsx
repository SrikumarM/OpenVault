"use client";

import { BadgeCheck, KeyRound, Pencil, Plus, Trash2, Users } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Badge, Button, Card, EmptyState, ErrorText, Field, Notice, PageHeader, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { permissionInfo } from "@/lib/permission-labels";
import { useCan, useManifest } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { CANCELLED, useStepUp } from "@/lib/step-up";

interface Role {
  id: string;
  key: string | null;
  name: string;
  description: string | null;
  system: boolean;
  permissions: string[];
  /** What of a built-in role may be changed (the Member role's self-service part); null for a custom role, which is all yours. */
  editable: string[] | null;
  members: number;
}
interface CatalogEntry {
  key: string;
  risk: "L" | "M" | "H" | "C";
  held: boolean;
  /** Self-service: acts on your own account only. `counterpart` does the same to someone else (null: nobody can). */
  own?: boolean;
  counterpart?: string | null;
}
interface Draft {
  id: string | null;
  name: string;
  description: string;
  permissions: Set<string>;
  system: boolean;
  /** Built-in role: the only permissions that may be switched. */
  editable: Set<string> | null;
}

const RISK: Record<CatalogEntry["risk"], { label: string; tone: "ok" | "info" | "warn" | "danger" }> = {
  L: { label: "low", tone: "ok" },
  M: { label: "medium", tone: "info" },
  H: { label: "high", tone: "warn" },
  C: { label: "critical", tone: "danger" },
};

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");

export default function Roles() {
  const router = useRouter();
  const { status } = useSession();
  const { refresh } = useManifest();
  const canCreate = useCan("admin.roles.action.create");
  const canUpdate = useCan("admin.roles.action.update");
  const canDelete = useCan("admin.roles.action.delete");

  const [roles, setRoles] = useState<Role[] | null>(null);
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { run } = useStepUp();

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  const load = useCallback(async () => {
    try {
      const r = await api<{ roles: Role[]; catalog: CatalogEntry[] }>("GET", "/roles");
      setRoles(r.roles);
      setCatalog(r.catalog);
    } catch (e) {
      setError(msg(e));
      setRoles([]);
    }
  }, []);
  useEffect(() => {
    if (status === "unlocked") void load();
  }, [status, load]);

  /**
   * Runs a change. The account password is asked in a popup only when the server wants it (once per five minutes);
   * `sure` also asks "are you sure?" first, for what cannot be undone.
   */
  async function change(action: () => Promise<unknown>, done: string, sure?: { title: string; message: string; confirmLabel: string }) {
    setError(null);
    setNotice(null);
    try {
      if ((await run(action, sure ? { ...sure, confirm: true, destructive: true } : {})) === CANCELLED) return;
      setNotice(done);
      await load();
      await refresh(); // your own menu may have changed
    } catch (e) {
      setError(msg(e));
    }
  }

  const grouped = useMemo(() => {
    const g = new Map<string, CatalogEntry[]>();
    const needle = filter.trim().toLowerCase();
    for (const c of catalog.filter((c) => !needle || `${c.key} ${permissionInfo(c.key).label}`.toLowerCase().includes(needle))) {
      const group = permissionInfo(c.key).group;
      g.set(group, [...(g.get(group) ?? []), c]);
    }
    return [...g.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [catalog, filter]);

  function save() {
    if (!draft) return;
    const body = { name: draft.name.trim(), description: draft.description.trim() || undefined, permissions: [...draft.permissions] };
    if (!body.name) return setError("Give the role a name.");
    if (draft.system && draft.id) {
      const id = draft.id;
      return void change(async () => {
        await api("PATCH", `/roles/${id}`, { permissions: body.permissions });
        setDraft(null);
      }, `Saved the switchable permissions of the ${body.name} role.`);
    }
    void change(async () => {
      if (draft.id) await api("PATCH", `/roles/${draft.id}`, { ...body, description: draft.description.trim() });
      else await api("POST", "/roles", body);
      setDraft(null);
    }, draft.id ? `Saved the role "${body.name}".` : `Created the role "${body.name}".`);
  }

  const toggle = (key: string) =>
    setDraft((d) => {
      if (!d || (d.system && !d.editable?.has(key))) return d;
      const next = new Set(d.permissions);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return { ...d, permissions: next };
    });

  if (status !== "unlocked") return null;

  return (
    <AppShell>
      <PageHeader
        title="Roles"
        subtitle="A role is a set of permissions. Everyone has the Member role; give people more roles in Users, in each person's panel."
        actions={
          canCreate && !draft ? (
            <Button icon={Plus} onClick={() => setDraft({ id: null, name: "", description: "", permissions: new Set(), system: false, editable: null })}>
              New role
            </Button>
          ) : undefined
        }
      />
      <ErrorText error={error} />
      {notice && <Notice tone="ok">{notice}</Notice>}

      {draft ? (
        <Card title={draft.system ? `${draft.name} (built in)` : draft.id ? "Edit role" : "New role"} icon={BadgeCheck}>
          {draft.system && (
            <Notice tone="info" className="mb-4">
              {draft.editable?.size
                ? "Built-in roles are kept in step with the application. Only the self-service permissions (Your account) and template files (export and import) can be switched here: take one out to turn it off for everyone, then give it back to chosen people with a role."
                : "Built-in roles are kept in step with the application and cannot be changed."}
            </Notice>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Role name" required maxLength={60} value={draft.name} disabled={draft.system} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            <Field label="Description" maxLength={200} value={draft.description} disabled={draft.system} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
          </div>
          <p className="mb-2 mt-5 text-sm text-muted">
            {draft.permissions.size} selected. A role says what people may do; it never opens a vault. Keys (items) follow both: the role must allow the action, and the person must own the vault or have it shared. You can only give permissions you hold yourself.
          </p>
          <input aria-label="Filter permissions" placeholder="Filter permissions" className={inputClass + " mb-3 max-w-xs"} value={filter} onChange={(e) => setFilter(e.target.value)} />
          <div className="space-y-4">
            {grouped.map(([group, list]) => (
              <fieldset key={group} className="rounded-xl border border-line p-3">
                <legend className="px-1.5 text-sm font-semibold">{group}</legend>
                <ul className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
                  {list.map((c) => {
                    const on = draft.permissions.has(c.key);
                    const locked = (draft.system && !draft.editable?.has(c.key)) || (!c.held && !on);
                    return (
                      <li key={c.key}>
                        <label className={`flex items-center gap-2 text-sm ${locked ? "opacity-60" : "cursor-pointer"}`} title={!c.held && !draft.system ? "You do not hold this permission, so you cannot give it" : undefined}>
                          <input type="checkbox" className="accent-brand" checked={on} disabled={locked} onChange={() => toggle(c.key)} />
                          <span className="min-w-0 flex-1" title={c.own ? (c.counterpart ? `Own account only. For other people: ${c.counterpart}` : "Own account only. Nobody can do this for someone else.") : undefined}>
                            <span className="block truncate">{permissionInfo(c.key).label}</span>
                            <span className="block truncate font-mono text-[11px] text-muted">{c.key}</span>
                          </span>
                          {c.own && <Badge tone="brand">own</Badge>}
                          <Badge tone={RISK[c.risk].tone}>{RISK[c.risk].label}</Badge>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </fieldset>
            ))}
          </div>
          <div className="mt-5 flex flex-wrap gap-2">
            {(draft.system ? !!draft.editable?.size && canUpdate : draft.id ? canUpdate : canCreate) && <Button onClick={save}>Save role</Button>}
            <Button variant="ghost" onClick={() => (setDraft(null), setFilter(""))}>
              {draft.system ? "Close" : "Cancel"}
            </Button>
          </div>
        </Card>
      ) : roles === null ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : roles.length === 0 ? (
        <EmptyState icon={BadgeCheck} title="No roles to show">
          You may not have permission to see roles.
        </EmptyState>
      ) : (
        <>
        <section className="surface overflow-hidden">
          <div className="overflow-x-auto">
            <table aria-label="Roles" className="w-full min-w-[36rem] text-left text-sm">
              <thead className="text-xs text-muted">
                <tr className="border-b border-line bg-raised/60">
                  <th scope="col" className="px-5 py-3 font-semibold">
                    Role
                  </th>
                  <th scope="col" className="px-3 py-3 text-right font-semibold">
                    Permissions
                  </th>
                  <th scope="col" className="px-3 py-3 text-right font-semibold">
                    People
                  </th>
                  <th scope="col" className="px-5 py-3">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {roles.map((r) => {
                  const openRole = () => setDraft({ id: r.id, name: r.name, description: r.description ?? "", permissions: new Set(r.permissions), system: r.system, editable: r.editable ? new Set(r.editable) : null });
                  const viewOnly = !canUpdate || (r.system && !r.editable?.length);
                  return (
                    <tr key={r.id} aria-label={r.name} className="cursor-pointer transition hover:bg-raised/60" onClick={openRole}>
                      <td className="px-5 py-3">
                        <span className="flex min-w-0 items-center gap-3">
                          <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-brand-soft text-brand">
                            <BadgeCheck className="h-[18px] w-[18px]" />
                          </span>
                          <span className="min-w-0">
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="truncate font-semibold">{r.name}</span>
                              {r.system ? <Badge tone="brand">Built in</Badge> : <Badge tone="neutral">Custom</Badge>}
                            </span>
                            <span className="line-clamp-2 max-w-[40rem] text-xs text-muted">{r.description || "No description"}</span>
                          </span>
                        </span>
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums">
                        <span className="inline-flex items-center gap-1.5">
                          <KeyRound className="h-3.5 w-3.5 text-muted" aria-hidden />
                          {r.permissions.length}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                        <span className="inline-flex items-center gap-1.5">
                          <Users className="h-3.5 w-3.5 text-muted" aria-hidden />
                          {r.key === "member" ? "Everyone" : r.members}
                        </span>
                      </td>
                      <td className="px-5 py-3" onClick={(e) => e.stopPropagation()}>
                        <span className="flex items-center justify-end gap-1.5">
                          <Button variant="ghost" size="sm" icon={Pencil} onClick={openRole} aria-label={viewOnly ? `View ${r.name}` : `Edit ${r.name}`}>
                            {viewOnly ? "View" : "Edit"}
                          </Button>
                          {!r.system && canDelete && (
                            <Button
                              variant="danger"
                              size="sm"
                              icon={Trash2}
                              aria-label={`Delete role ${r.name}`}
                              onClick={() =>
                                void change(() => api("DELETE", `/roles/${r.id}`), `Deleted the role "${r.name}".`, {
                                  title: `Delete the role "${r.name}"?`,
                                  message: "People who have it lose what it gave them.",
                                  confirmLabel: "Delete role",
                                })
                              }
                            >
                              Delete
                            </Button>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
        <p className="text-sm text-muted">
          To give someone a role, open them in{" "}
          <Link href="/access/users" className="font-semibold text-brand hover:underline">
            Users
          </Link>
          : their panel lists their roles and rules.
        </p>
        </>
      )}

    </AppShell>
  );
}
