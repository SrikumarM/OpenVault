"use client";

import {
  decryptShareRule,
  encryptShareRule,
  validateShareRule,
  SHARE_RULE_FIELDS,
  SHARE_RULE_OPS,
  type OpenedVault,
  type ShareRuleCondition,
  type ShareRuleDef,
  type ShareRuleRecipient,
} from "@pm/crypto";
import { clsx } from "clsx";
import { Fingerprint, ListFilter, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { KeyStatus, useKeyCheck } from "@/components/key-check";
import { Modal } from "@/components/modal";
import { Badge, Button, ErrorText, Notice, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { folderList, folderPath, loadVaultData, type VaultData } from "@/lib/items";
import { pinKeys } from "@/lib/key-pins";
import { checkFound, lookupRecipient, memoLookup, removeFromScope, type Recipient } from "@/lib/scope-share";
import { useSession } from "@/lib/session";
import { FIELD_LABEL, MAX_SYNC_ITEMS, MAX_SYNC_REMOVALS, OP_LABEL, checkRecipients, describeConditions, executeSync, matchingItems, planSync, ruleVerifier, type KeyProblem, type SyncPlan } from "@/lib/share-rules";
import { useDialogs } from "@/components/dialogs";
import { formatDate } from "@/lib/format";
import { When } from "@/components/time-zone";

interface ServerRule {
  id: string;
  vaultId: string;
  revision: number;
  ruleCt: string;
  recipients: { userId: string; level: "read" | "edit"; expiresAt: string | null; email: string | null }[];
  items: string[];
  lastSyncedAt: string | null;
  createdAt: string;
}
interface Loaded extends ServerRule {
  def: ShareRuleDef | null;
}

const msg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : "That did not work");
const toServer = (r: ShareRuleRecipient) => ({ userId: r.userId, level: r.level, expiresAt: r.expiresAt ?? null });
/** Who already has the whole vault (they need no item shares). */
async function vaultMembersOf(vaultId: string): Promise<Set<string>> {
  const r = await api<{ vaults: { vaultId: string; vaultMembers: { userId: string }[] }[] }>("GET", "/shared-by-me").catch(() => ({ vaults: [] }));
  return new Set(r.vaults.find((v) => v.vaultId === vaultId)?.vaultMembers.map((m) => m.userId) ?? []);
}

/**
 * Sharing by rules: "share the items that match these conditions with these people". Your browser does the matching
 * (the server cannot read items) and shares each matching item; Sync shares what matches since. "Shared by me" shows
 * each vault's rules above what it shares.
 */
export function useShareRules() {
  const { account } = useSession();
  const [rules, setRules] = useState<Loaded[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!account) return;
    try {
      const r = await api<{ rules: ServerRule[] }>("GET", "/share-rules");
      setRules(await Promise.all(r.rules.map(async (x) => ({ ...x, def: await decryptShareRule(account.accountKey, x).catch(() => null) }))));
    } catch (e) {
      setError(msg(e));
      setRules([]);
    }
  }, [account]);
  useEffect(() => {
    void load();
  }, [load]);
  return { rules, error, load };
}
export type { Loaded as LoadedRule };

/** One rule: what it matches, who gets the matches, how much it shared, and Sync / Edit / Delete. */
export function RuleRow({ rule: r, vault, onSync, onEdit, onDelete }: { rule: Loaded; vault: OpenedVault | undefined; onSync: () => void; onEdit: () => void; onDelete: () => void }) {
  return (
    <li aria-label={r.def?.name ?? "Unreadable rule"} className="px-4 py-3">
      <div className="flex flex-wrap items-start gap-3">
        <span aria-hidden className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-info-soft text-info">
          <ListFilter className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="flex flex-wrap items-center gap-2 font-medium">
            {r.def?.name ?? "(this rule cannot be opened)"}
            <Badge tone="info">rule</Badge>
          </p>
          {r.def && (
            <p className="text-sm text-muted">
              {r.def.scope.kind === "folder" ? "In one folder: " : "Anywhere in the vault: "}
              {describeConditions(r.def)}
            </p>
          )}
          <p className="flex flex-wrap items-center gap-1.5 text-sm">
            {r.recipients.map((x) => (
              <Badge key={x.userId} tone={x.level === "edit" ? "ok" : "neutral"}>
                {x.email ?? "someone who left"} · {x.level === "edit" ? "read and edit" : "read only"}
              </Badge>
            ))}
          </p>
          <p className="text-xs text-muted">
            {r.items.length} {r.items.length === 1 ? "item" : "items"} shared · last synced {r.lastSyncedAt ? <When at={r.lastSyncedAt} /> : "never"}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-1.5">
          <Button size="sm" icon={RefreshCw} disabled={!r.def || !vault} onClick={onSync} aria-label={`Sync ${r.def?.name ?? "rule"}`}>
            Sync
          </Button>
          <Button size="sm" variant="ghost" icon={Pencil} disabled={!r.def || !vault} onClick={onEdit} aria-label={`Edit ${r.def?.name ?? "rule"}`}>
            Edit
          </Button>
          <Button size="sm" variant="ghost" icon={Trash2} onClick={onDelete} aria-label={`Delete ${r.def?.name ?? "rule"}`}>
            Delete
          </Button>
        </div>
      </div>
    </li>
  );
}

/** What a rule's buttons open: the editor (new or existing), the Sync preview, and the delete question. */
export type RuleDialog = { kind: "edit"; rule: Loaded | null } | { kind: "sync"; rule: Loaded } | { kind: "delete"; rule: Loaded } | null;

export function RuleDialogs({ dialog, setDialog, onChanged }: { dialog: RuleDialog; setDialog: (d: RuleDialog) => void; onChanged: () => Promise<void> }) {
  const { vaults } = useSession();
  const { toast } = useDialogs();
  const owned = useMemo(() => vaults.filter((v) => v.owner !== false), [vaults]);
  if (!dialog) return null;
  if (dialog.kind === "edit")
    return (
      <RuleEditor
        rule={dialog.rule}
        vaults={owned}
        onClose={() => setDialog(null)}
        onSaved={async (saved, shareNow) => {
          setDialog(null);
          await onChanged();
          if (shareNow) setDialog({ kind: "sync", rule: saved });
          else toast("Saved the rule.");
        }}
      />
    );
  const vault = vaults.find((v) => v.id === dialog.rule.vaultId);
  if (dialog.kind === "sync")
    return dialog.rule.def && vault ? (
      <SyncDialog
        rule={dialog.rule as Loaded & { def: ShareRuleDef }}
        vault={vault}
        onClose={() => setDialog(null)}
        onDone={async (text) => {
          setDialog(null);
          toast(text);
          await onChanged();
        }}
      />
    ) : null;
  return (
    <DeleteRuleDialog
      rule={dialog.rule}
      vault={vault ?? null}
      onClose={() => setDialog(null)}
      onDone={async (text) => {
        setDialog(null);
        toast(text);
        await onChanged();
      }}
    />
  );
}

/** Create or change a rule: where it looks, what it matches, and who gets the matches. */
function RuleEditor({ rule, vaults, onClose, onSaved }: { rule: Loaded | null; vaults: OpenedVault[]; onClose: () => void; onSaved: (r: Loaded, shareNow: boolean) => void }) {
  const { account } = useSession();
  const start = rule?.def;
  const [name, setName] = useState(start?.name ?? "");
  const [vaultId, setVaultId] = useState(rule?.vaultId ?? vaults[0]?.id ?? "");
  const [where, setWhere] = useState<string>(start?.scope.kind === "folder" ? start.scope.folderId : "");
  const [match, setMatch] = useState<"all" | "any">(start?.match ?? "all");
  const [conditions, setConditions] = useState<ShareRuleCondition[]>(start?.conditions ?? [{ field: "tag", op: "is", value: "" }]);
  const [recipients, setRecipients] = useState<ShareRuleRecipient[]>(start?.recipients ?? []);
  const [data, setData] = useState<VaultData | null>(null);
  const [found, setFound] = useState<(Recipient & { fp: string; changed: boolean; known: boolean }) | null>(null);
  const [level, setLevel] = useState<"read" | "edit">("read");
  const [ends, setEnds] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const vault = vaults.find((v) => v.id === vaultId);

  useEffect(() => {
    setData(null);
    if (vault) loadVaultData(vault).then(setData, () => setData(null));
  }, [vault]);

  const def: ShareRuleDef = { name: name.trim(), scope: where ? { kind: "folder", folderId: where } : { kind: "vault" }, match, conditions, recipients };
  const ready = conditions.every((c) => c.value.trim());
  const count = data && ready ? matchingItems(def, data).length : null;
  const setCondition = (i: number, patch: Partial<ShareRuleCondition>) => setConditions(conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  async function find(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email") ?? "").trim();
    setError(null);
    try {
      if (!account) return;
      setFound(await checkFound(account.accountKey, await lookupRecipient(email)));
    } catch (err) {
      setFound(null);
      setError(err instanceof ApiError && err.status === 404 ? "No colleague with that address." : msg(err));
    }
  }

  async function save(shareNow: boolean) {
    const problem = validateShareRule(def);
    if (problem) return setError(problem);
    if (!account || !vault) return;
    setBusy(true);
    setError(null);
    try {
      if (rule) {
        const revision = rule.revision + 1;
        await api("PUT", `/share-rules/${rule.id}`, { baseRevision: rule.revision, ruleCt: await encryptShareRule(account.accountKey, rule.id, revision, def), recipients: recipients.map(toServer) });
        onSaved({ ...rule, revision, def }, shareNow);
      } else {
        const id = crypto.randomUUID();
        const ruleCt = await encryptShareRule(account.accountKey, id, 1, def);
        await api("POST", "/share-rules", { id, vaultId, ruleCt, recipients: recipients.map(toServer) });
        onSaved({ id, vaultId, revision: 1, ruleCt, recipients: recipients.map((r) => ({ ...toServer(r), email: r.email })), items: [], lastSyncedAt: null, createdAt: new Date().toISOString(), def }, shareNow);
      }
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }

  return (
    <Modal title={rule ? "Edit sharing rule" : "New sharing rule"} description="The conditions are encrypted so only you can read them." size="lg" onClose={onClose}>
      <div className="space-y-5">
        <label className="block space-y-1.5">
          <span className="text-[13px] font-semibold">Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="For example: Production for the on-call team" className={inputClass} />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1.5">
            <span className="text-[13px] font-semibold">Vault</span>
            <select value={vaultId} disabled={!!rule} onChange={(e) => (setVaultId(e.target.value), setWhere(""))} className={inputClass}>
              {vaults.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.meta.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1.5">
            <span className="text-[13px] font-semibold">Where</span>
            <select value={where} onChange={(e) => setWhere(e.target.value)} className={inputClass}>
              <option value="">Anywhere in the vault</option>
              {data &&
                folderList(data.folders).map(({ folder }) => (
                  <option key={folder.id} value={folder.id}>
                    In {folderPath(data.folders, folder.id)} and below
                  </option>
                ))}
            </select>
          </label>
        </div>

        <fieldset className="space-y-2">
          <legend className="mb-1 flex flex-wrap items-center gap-2 text-[13px] font-semibold">
            Items that match
            <select aria-label="How conditions combine" value={match} onChange={(e) => setMatch(e.target.value as "all" | "any")} className={inputClass + " !w-auto !py-1 text-xs"}>
              <option value="all">all of these</option>
              <option value="any">any of these</option>
            </select>
          </legend>
          {conditions.map((c, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <select aria-label={`Field of condition ${i + 1}`} value={c.field} onChange={(e) => setCondition(i, { field: e.target.value as ShareRuleCondition["field"] })} className={inputClass + " !w-auto"}>
                {SHARE_RULE_FIELDS.map((f) => (
                  <option key={f} value={f}>
                    {FIELD_LABEL[f]}
                  </option>
                ))}
              </select>
              <select aria-label={`Comparison of condition ${i + 1}`} value={c.op} onChange={(e) => setCondition(i, { op: e.target.value as ShareRuleCondition["op"] })} className={inputClass + " !w-auto"}>
                {SHARE_RULE_OPS.map((o) => (
                  <option key={o} value={o}>
                    {OP_LABEL[o]}
                  </option>
                ))}
              </select>
              <input aria-label={`Value of condition ${i + 1}`} value={c.value} onChange={(e) => setCondition(i, { value: e.target.value })} maxLength={200} className={inputClass + " min-w-40 flex-1"} />
              {conditions.length > 1 && (
                <button type="button" aria-label={`Remove condition ${i + 1}`} onClick={() => setConditions(conditions.filter((_, j) => j !== i))} className="grid h-10 w-10 place-items-center rounded-xl text-muted hover:bg-danger-soft hover:text-danger">
                  <X className="h-4 w-4" aria-hidden />
                </button>
              )}
            </div>
          ))}
          {conditions.length < 10 && (
            <Button type="button" size="sm" variant="ghost" icon={Plus} onClick={() => setConditions([...conditions, { field: "title", op: "contains", value: "" }])}>
              Add a condition
            </Button>
          )}
          <p role="status" className="text-sm">
            {count === null ? <span className="text-muted">Fill in the conditions to see what matches.</span> : <strong>{count} {count === 1 ? "item matches" : "items match"} now.</strong>}
          </p>
        </fieldset>

        <section aria-label="People" className="space-y-2">
          <h3 className="text-[13px] font-semibold">Share with</h3>
          {recipients.length > 0 && (
            <ul className="divide-y divide-line rounded-xl ring-1 ring-line">
              {recipients.map((r) => (
                <li key={r.userId} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">{r.email}</span>
                  <Badge tone={r.level === "edit" ? "ok" : "neutral"}>{r.level === "edit" ? "Read and edit" : "Read only"}</Badge>
                  {r.expiresAt && <span className="text-xs text-muted">until {formatDate(r.expiresAt)}</span>}
                  <button type="button" aria-label={`Remove ${r.email}`} onClick={() => setRecipients(recipients.filter((x) => x.userId !== r.userId))} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-danger-soft hover:text-danger">
                    <X className="h-4 w-4" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {found ? (
            <div className="space-y-3 rounded-xl bg-raised/60 p-3">
              <p className="text-sm">
                <strong>{found.email}</strong>: check this fingerprint with them through another channel.
              </p>
              <code className="flex items-center gap-2 break-all rounded-lg bg-panel p-2.5 font-mono text-xs ring-1 ring-line">
                <Fingerprint className="h-4 w-4 shrink-0 text-brand" aria-hidden />
                {found.fp}
              </code>
              <KeyStatus changed={found.changed} known={found.known} />
              <div className="flex flex-wrap items-end gap-2">
                <select aria-label="Access level" value={level} onChange={(e) => setLevel(e.target.value as "read" | "edit")} className={inputClass + " !w-auto"}>
                  <option value="read">Read only</option>
                  <option value="edit">Read and edit</option>
                </select>
                <input type="date" aria-label="Access ends on (optional)" value={ends} onChange={(e) => setEnds(e.target.value)} className={inputClass + " !w-auto"} />
                <Button
                  type="button"
                  onClick={() => {
                    // A pin lost here only means being asked again later; the rule keeps its own copy.
                    if (account) void pinKeys(account.accountKey, { [found.userId]: found.fp }).catch(() => undefined);
                    if (!recipients.some((x) => x.userId === found.userId))
                      setRecipients([...recipients, { userId: found.userId, email: found.email, fingerprint: found.fp, level, expiresAt: ends ? new Date(`${ends}T23:59:59`).toISOString() : null }]);
                    setFound(null);
                    setEnds("");
                  }}
                >
                  It matches, add
                </Button>
                <Button type="button" variant="ghost" onClick={() => setFound(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <form onSubmit={find} className="flex flex-wrap items-end gap-2">
              <input name="email" type="email" required aria-label="Colleague's email" placeholder="Colleague's email" className={inputClass + " min-w-56 flex-1"} />
              <Button type="submit" variant="soft">
                Find
              </Button>
            </form>
          )}
        </section>

        <ErrorText error={error} />
        <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void save(false)}>
            Save only
          </Button>
          <Button type="button" loading={busy} onClick={() => void save(true)}>
            Save and share now
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** What a sync will do, shown first; then it does it, one item at a time. */
function SyncDialog({ rule, vault, onClose, onDone }: { rule: Loaded & { def: ShareRuleDef }; vault: OpenedVault; onClose: () => void; onDone: (text: string) => void }) {
  const { account } = useSession();
  const keyCheck = useKeyCheck();
  const [state, setState] = useState<{ data: VaultData; plan: SyncPlan; people: Map<string, Recipient>; problems: KeyProblem[] } | null>(null);
  const [def, setDef] = useState(rule.def);
  const [revision, setRevision] = useState(rule.revision);
  const [removeStale, setRemoveStale] = useState(false);
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const prepare = useCallback(async () => {
    setError(null);
    try {
      const [data, members, checked] = await Promise.all([loadVaultData(vault), vaultMembersOf(vault.id), checkRecipients(def)]);
      setState({ data, plan: planSync(def, new Set(rule.items), data, members), people: checked.ok, problems: checked.problems });
    } catch (e) {
      setError(msg(e));
    }
  }, [vault, def, rule.items]);
  useEffect(() => {
    void prepare();
  }, [prepare]);

  /** A recipient's key changed: after checking the new fingerprint with them, the rule trusts the new key. */
  async function trust(p: KeyProblem) {
    if (!account || !p.found || !p.now) return;
    const next: ShareRuleDef = { ...def, recipients: def.recipients.map((r) => (r.userId === p.recipient.userId ? { ...r, fingerprint: p.now! } : r)) };
    try {
      await api("PUT", `/share-rules/${rule.id}`, { baseRevision: revision, ruleCt: await encryptShareRule(account.accountKey, rule.id, revision + 1, next), recipients: next.recipients.map(toServer) });
      await pinKeys(account.accountKey, { [p.recipient.userId]: p.now });
      setRevision(revision + 1);
      setDef(next);
    } catch (e) {
      setError(msg(e));
    }
  }

  async function run() {
    if (!state || !keyCheck) return;
    setError(null);
    try {
      const r = await executeSync(rule.id, vault, state.data, state.plan, state.people, {
        removeStale,
        ruleRecipients: def.recipients.map((x) => x.userId),
        // Nobody is asked during a sync: only keys already pinned or recorded in this rule are used.
        check: { ...(await keyCheck()), verify: ruleVerifier(def) },
        onProgress: (done, total) => setProgress([done, total]),
      });
      const parts = [`Shared ${r.shared} ${r.shared === 1 ? "item" : "items"}`];
      if (r.removed) parts.push(`stopped sharing ${r.removed}`);
      if (r.failed.length) parts.push(`${r.failed.length} could not be shared (${r.failed[0]!.title}: ${r.failed[0]!.reason})`);
      onDone(`${parts.join(", ")}.`);
    } catch (e) {
      setError(msg(e));
      setProgress(null);
    }
  }

  const plan = state?.plan;
  const willShare = plan ? Math.min(plan.toShare.length, MAX_SYNC_ITEMS) : 0;
  const willRemove = plan && removeStale ? Math.min(plan.stale.length, MAX_SYNC_REMOVALS) : 0;
  return (
    <Modal title={`Sync "${def.name}"`} description={describeConditions(def)} onClose={progress ? () => undefined : onClose}>
      <div className="space-y-4">
        {!state ? (
          error ? (
            <ErrorText error={error} />
          ) : (
            <p className="text-sm text-muted">Finding the items that match…</p>
          )
        ) : (
          <>
            {state.problems.length > 0 && (
              <div className="space-y-2 rounded-xl bg-warn-soft p-3 text-sm">
                {state.problems.map((p) => (
                  <div key={p.recipient.userId} className="space-y-1.5">
                    <p>
                      <strong>{p.recipient.email}</strong>{" "}
                      {p.found ? "has a different key than when you added them. Nothing is shared with them until you check the new fingerprint with them:" : "can no longer receive shares. They are skipped."}
                    </p>
                    {p.found && p.now && (
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="break-all rounded-lg bg-panel px-2 py-1 font-mono text-xs ring-1 ring-line">{p.now}</code>
                        <Button size="sm" variant="ghost" onClick={() => void trust(p)}>
                          It matches, trust the new key
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            <section aria-label="To share" className="space-y-1.5">
              <h3 className="text-sm font-semibold">
                {plan!.toShare.length} {plan!.toShare.length === 1 ? "item" : "items"} to share
                {plan!.toShare.length > MAX_SYNC_ITEMS && <span className="font-normal text-muted"> ({MAX_SYNC_ITEMS} now, the rest at the next sync)</span>}
              </h3>
              {plan!.toShare.length > 0 && (
                <ul className="max-h-48 divide-y divide-line overflow-auto rounded-xl bg-raised/60 px-3 text-sm">
                  {plan!.toShare.slice(0, 100).map((t) => (
                    <li key={t.row.id} className="flex flex-wrap items-center gap-2 py-1.5">
                      <span className="min-w-0 flex-1 truncate">{t.row.data.title}</span>
                      <span className="text-xs text-muted">for {t.missing.map((m) => m.email).join(", ")}</span>
                    </li>
                  ))}
                </ul>
              )}
              {plan!.covered > 0 && <p className="text-xs text-muted">{plan!.covered} more already shared with everyone on this rule.</p>}
            </section>
            {plan!.stale.length > 0 && (
              <section aria-label="No longer matching" className="space-y-1.5">
                <h3 className="text-sm font-semibold">
                  {plan!.stale.length} {plan!.stale.length === 1 ? "item no longer matches" : "items no longer match"}
                </h3>
                <p className="text-xs text-muted">{plan!.stale.slice(0, 5).map((s) => s.title).join(", ")}{plan!.stale.length > 5 ? "…" : ""}</p>
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-0.5 h-4 w-4 accent-brand" checked={removeStale} onChange={(e) => setRemoveStale(e.target.checked)} />
                  <span>
                    Stop sharing them with this rule&apos;s people
                    <span className="block text-xs text-muted">Each item gets a new key; anyone it was shared with by hand keeps it.</span>
                  </span>
                </label>
              </section>
            )}
            {progress && (
              <div className="space-y-1">
                <div className="h-2 rounded-full bg-raised">
                  <div className="h-2 rounded-full bg-brand transition-all" style={{ width: `${(progress[0] / Math.max(1, progress[1])) * 100}%` }} />
                </div>
                <p role="status" className="text-xs text-muted">
                  {progress[0]} of {progress[1]} done
                </p>
              </div>
            )}
            <ErrorText error={error} />
            {!state.people.size && <Notice tone="warn">Nobody on this rule can receive shares right now.</Notice>}
          </>
        )}
        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button type="button" variant="ghost" onClick={onClose} disabled={!!progress}>
            Cancel
          </Button>
          <Button type="button" icon={RefreshCw} loading={!!progress} disabled={!state || (!willShare && !willRemove) || !state.people.size} onClick={() => void run()}>
            {willShare ? `Share ${willShare} ${willShare === 1 ? "item" : "items"}` : willRemove ? "Stop sharing" : "Nothing to share"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Deleting a rule leaves what it shared shared, unless you choose to stop that too. */
function DeleteRuleDialog({ rule, vault, onClose, onDone }: { rule: Loaded; vault: OpenedVault | null; onClose: () => void; onDone: (text: string) => void }) {
  const keyCheck = useKeyCheck();
  const [unshare, setUnshare] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      let stopped = 0;
      const failed: { title: string; reason: string }[] = [];
      if (unshare && vault && rule.items.length) {
        if (!keyCheck) throw new Error("Unlock your vault first");
        const data = await loadVaultData(vault);
        const ids = new Set(rule.recipients.map((r) => r.userId));
        // Nobody is asked here: only keys already pinned or recorded in this rule are used; the rest fail before removal.
        const check = { ...(await keyCheck()), verify: ruleVerifier(rule.def) };
        const lookup = memoLookup();
        for (const itemId of rule.items) {
          const scope = data.scopes.get(itemId);
          const leaving = scope && scope.scopeType === "ITEM" ? scope.members.map((m) => m.userId).filter((id) => ids.has(id)) : [];
          if (scope && leaving.length) {
            try {
              await removeFromScope(vault, data, scope, leaving, check, lookup);
              stopped++;
            } catch (err) {
              failed.push({ title: data.items.get(itemId)?.data.title ?? "(deleted item)", reason: msg(err) });
            }
          }
        }
      }
      // Keep the rule while some of what it shared is still shared, so trying again can finish the job.
      if (failed.length) throw new Error(`Stopped sharing ${stopped}, but not ${failed.length} (${failed[0]!.title}: ${failed[0]!.reason}) The rule was kept; untick the box to delete it anyway.`);
      await api("DELETE", `/share-rules/${rule.id}`);
      onDone(stopped ? `Deleted the rule and stopped sharing ${stopped} ${stopped === 1 ? "item" : "items"}.` : "Deleted the rule. What it shared stays shared.");
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }
  return (
    <Modal title={`Delete "${rule.def?.name ?? "this rule"}"?`} size="sm" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-muted">The rule stops; Sync is gone with it.</p>
        {rule.items.length > 0 && vault && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-brand" checked={unshare} onChange={(e) => setUnshare(e.target.checked)} />
            <span>
              Also stop sharing the {rule.items.length} {rule.items.length === 1 ? "item" : "items"} it shared
              <span className="block text-xs text-muted">With this rule&apos;s people only. Each item gets a new key.</span>
            </span>
          </label>
        )}
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" loading={busy} className={clsx(busy && "cursor-wait")}>
            Delete rule
          </Button>
        </div>
      </form>
    </Modal>
  );
}
