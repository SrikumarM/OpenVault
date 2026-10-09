"use client";

import { deriveLoginAuthKey, type LoginKeys } from "@pm/crypto";
import { BadgeCheck, Lock, Pencil, Plus, ShieldAlert, Trash2, UserCog } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Badge, Button, Card, EmptyState, ErrorText, Field, Notice, PageHeader, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useCan, useManifest } from "@/lib/manifest";
import { useDialogs } from "@/components/dialogs";
import { useSession } from "@/lib/session";

interface Role {
  id: string;
  key: string | null;
  name: string;
  description: string | null;
  system: boolean;
  permissions: string[];
  members: number;
}
interface CatalogEntry {
  key: string;
  risk: "L" | "M" | "H" | "C";
  held: boolean;
}
interface Member {
  userId: string;
  email: string;
  owner: boolean;
  suspended: boolean;
  roles: { id: string; name: string }[];
}
interface Draft {
  id: string | null;
  name: string;
  description: string;
  permissions: Set<string>;
  system: boolean;
}

const GROUPS: Record<string, string> = {
  dashboard: "Dashboard",
  vault: "Vault menu",
  sharing: "Sharing menu",
  import: "Import",
  export: "Export",
  settings: "Settings",
  preferences: "Preferences",
  generator: "Generator",
  organization: "Organization",
  member: "People",
  team: "Teams",
  role: "Roles",
  permission: "Permissions",
  security: "Security",
  session: "Sessions",
  device: "Devices",
  logs: "Logs",
  audit: "Audit",
  escrow: "Recovery escrow",
};
const RISK: Record<CatalogEntry["risk"], { label: string; tone: "ok" | "info" | "warn" | "danger" }> = {
  L: { label: "low", tone: "ok" },
  M: { label: "medium", tone: "info" },
  H: { label: "high", tone: "warn" },
  C: { label: "critical", tone: "danger" },
};

async function stepUp(password: string): Promise<void> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  await api("POST", "/auth/step-up", { authKey: await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams) });
}
const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");

export default function Roles() {
  const router = useRouter();
  const { status } = useSession();
  const { refresh } = useManifest();
  const canCreate = useCan("admin.roles.action.create");
  const canUpdate = useCan("admin.roles.action.update");
  const canDelete = useCan("admin.roles.action.delete");
  const canAssign = useCan("admin.roles.action.assign");

  const [roles, setRoles] = useState<Role[] | null>(null);
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingPerson, setEditingPerson] = useState<{ userId: string; roleIds: Set<string> } | null>(null);
  const [password, setPassword] = useState("");
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { confirm: ask } = useDialogs();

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
    api<{ members: Member[] }>("GET", "/authz/members")
      .then((r) => setMembers(r.members))
      .catch(() => setMembers(null)); // roles can be read without being allowed to see the people list
  }, []);
  useEffect(() => {
    if (status === "unlocked") void load();
  }, [status, load]);

  /** Runs a change after confirming the account password once; the server then lets changes through for five minutes. */
  async function change(run: () => Promise<unknown>, done: string) {
    setError(null);
    setNotice(null);
    if (!password) return setError("Enter your account password in the box above first.");
    try {
      await stepUp(password);
      await run();
      setNotice(done);
      await load();
      await refresh(); // your own menu may have changed
    } catch (e) {
      setError(msg(e));
    }
  }

  const grouped = useMemo(() => {
    const g = new Map<string, CatalogEntry[]>();
    for (const c of catalog.filter((c) => !filter || c.key.includes(filter.toLowerCase()))) {
      const group = c.key.split(".")[0]!;
      g.set(group, [...(g.get(group) ?? []), c]);
    }
    return [...g.entries()].sort((a, b) => (GROUPS[a[0]] ?? a[0]).localeCompare(GROUPS[b[0]] ?? b[0]));
  }, [catalog, filter]);

  function save() {
    if (!draft) return;
    const body = { name: draft.name.trim(), description: draft.description.trim() || undefined, permissions: [...draft.permissions] };
    if (!body.name) return setError("Give the role a name.");
    void change(async () => {
      if (draft.id) await api("PATCH", `/roles/${draft.id}`, { ...body, description: draft.description.trim() });
      else await api("POST", "/roles", body);
      setDraft(null);
    }, draft.id ? `Saved the role "${body.name}".` : `Created the role "${body.name}".`);
  }

  const toggle = (key: string) =>
    setDraft((d) => {
      if (!d || d.system) return d;
      const next = new Set(d.permissions);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return { ...d, permissions: next };
    });

  if (status !== "unlocked") return null;
  const assignable = (roles ?? []).filter((r) => r.key !== "member");

  return (
    <AppShell>
      <PageHeader
        title="Roles"
        subtitle="A role is a set of permissions. Everyone has the Member role; give people more by adding roles."
        actions={
          canCreate && !draft ? (
            <Button icon={Plus} onClick={() => setDraft({ id: null, name: "", description: "", permissions: new Set(), system: false })}>
              New role
            </Button>
          ) : undefined
        }
      />
      <ErrorText error={error} />
      {notice && <Notice tone="ok">{notice}</Notice>}

      {(canCreate || canUpdate || canDelete || canAssign) && (
        <Card title="Confirm changes" icon={Lock}>
          <div className="max-w-sm">
            <Field label="Confirm with account password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} hint="Needed for any change on this page. Kept only while this page is open." />
          </div>
        </Card>
      )}

      {draft ? (
        <Card title={draft.system ? `${draft.name} (built in)` : draft.id ? "Edit role" : "New role"} icon={BadgeCheck}>
          {draft.system && <Notice tone="info" className="mb-4">Built-in roles are kept in step with the application and cannot be changed.</Notice>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Role name" required maxLength={60} value={draft.name} disabled={draft.system} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            <Field label="Description" maxLength={200} value={draft.description} disabled={draft.system} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
          </div>
          <p className="mb-2 mt-5 text-sm text-muted">
            {draft.permissions.size} selected. Access to vault contents is never part of a role: it comes from sharing a vault. You can only give permissions you hold yourself.
          </p>
          <input aria-label="Filter permissions" placeholder="Filter permissions" className={inputClass + " mb-3 max-w-xs"} value={filter} onChange={(e) => setFilter(e.target.value)} />
          <div className="space-y-4">
            {grouped.map(([group, list]) => (
              <fieldset key={group} className="rounded-xl border border-line p-3">
                <legend className="px-1.5 text-sm font-semibold">{GROUPS[group] ?? group}</legend>
                <ul className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
                  {list.map((c) => {
                    const on = draft.permissions.has(c.key);
                    const locked = draft.system || (!c.held && !on);
                    return (
                      <li key={c.key}>
                        <label className={`flex items-center gap-2 text-sm ${locked ? "opacity-60" : "cursor-pointer"}`} title={!c.held && !draft.system ? "You do not hold this permission, so you cannot give it" : undefined}>
                          <input type="checkbox" className="accent-brand" checked={on} disabled={locked} onChange={() => toggle(c.key)} />
                          <span className="min-w-0 flex-1 truncate font-mono text-xs">{c.key}</span>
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
            {!draft.system && (draft.id ? canUpdate : canCreate) && <Button onClick={save}>Save role</Button>}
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
        <ul className="space-y-2.5">
          {roles.map((r) => (
            <li key={r.id} className="rounded-2xl border border-line bg-panel p-3.5 shadow-card">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 font-semibold">
                    {r.name}
                    {r.system ? <Badge tone="brand">built in</Badge> : <Badge tone="neutral">custom</Badge>}
                    <Badge tone="info">
                      {r.members} {r.members === 1 ? "person" : "people"}
                    </Badge>
                    <Badge tone="neutral">{r.permissions.length} permissions</Badge>
                  </p>
                  {r.description && <p className="truncate text-sm text-muted">{r.description}</p>}
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <Button variant="ghost" size="sm" icon={Pencil} onClick={() => setDraft({ id: r.id, name: r.name, description: r.description ?? "", permissions: new Set(r.permissions), system: r.system })}>
                    {r.system || !canUpdate ? `View ${r.name}` : `Edit ${r.name}`}
                  </Button>
                  {!r.system && canDelete && (
                    <Button
                      variant="danger"
                      size="sm"
                      icon={Trash2}
                      aria-label={`Delete role ${r.name}`}
                      onClick={async () => {
                        if (await ask({ title: `Delete the role "${r.name}"?`, message: "People who have it lose what it gave them.", confirmLabel: "Delete role", destructive: true })) void change(() => api("DELETE", `/roles/${r.id}`), `Deleted the role "${r.name}".`);
                      }}
                    >
                      Delete
                    </Button>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {!draft && members && (
        <Card title="People" icon={UserCog}>
          <ul className="divide-y divide-line">
            {members.map((m) => {
              const editing = editingPerson?.userId === m.userId;
              return (
                <li key={m.userId} className="py-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate font-medium">
                        {m.email} {m.suspended && <Badge tone="warn">suspended</Badge>}
                      </p>
                      <p className="flex flex-wrap gap-1.5 pt-1">
                        {m.owner ? <Badge tone="brand">owner · every organization permission</Badge> : <Badge tone="neutral">Member</Badge>}
                        {m.roles.map((r) => (
                          <Badge key={r.id} tone="info">
                            {r.name}
                          </Badge>
                        ))}
                      </p>
                    </div>
                    {canAssign && !m.owner && !editing && (
                      <Button variant="ghost" size="sm" icon={Pencil} aria-label={`Change roles of ${m.email}`} onClick={() => setEditingPerson({ userId: m.userId, roleIds: new Set(m.roles.map((r) => r.id)) })}>
                        Change roles
                      </Button>
                    )}
                  </div>
                  {editing && editingPerson && (
                    <div className="mt-3 space-y-3 rounded-xl bg-raised p-3">
                      <p className="flex items-center gap-1.5 text-sm text-muted">
                        <ShieldAlert className="h-4 w-4" aria-hidden /> Everyone keeps the Member role. Pick any more.
                      </p>
                      <ul className="flex flex-wrap gap-x-5 gap-y-2">
                        {assignable.map((r) => (
                          <li key={r.id}>
                            <label className="flex cursor-pointer items-center gap-1.5 text-sm">
                              <input
                                type="checkbox"
                                className="accent-brand"
                                checked={editingPerson.roleIds.has(r.id)}
                                onChange={(e) => {
                                  const next = new Set(editingPerson.roleIds);
                                  if (e.target.checked) next.add(r.id);
                                  else next.delete(r.id);
                                  setEditingPerson({ ...editingPerson, roleIds: next });
                                }}
                              />
                              {r.name}
                            </label>
                          </li>
                        ))}
                        {assignable.length === 0 && <li className="text-sm text-muted">There are no other roles yet.</li>}
                      </ul>
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          onClick={() => {
                            const ids = [...editingPerson.roleIds];
                            void change(async () => {
                              await api("PUT", `/members/${m.userId}/roles`, { roleIds: ids });
                              setEditingPerson(null);
                            }, `Updated the roles of ${m.email}.`);
                          }}
                        >
                          Save roles
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditingPerson(null)}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </AppShell>
  );
}
