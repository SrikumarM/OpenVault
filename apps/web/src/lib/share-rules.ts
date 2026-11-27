import type { OpenedVault, ShareRuleCondition, ShareRuleDef, ShareRuleRecipient } from "@pm/crypto";
import { api } from "./api";
import { folderScopeOf, subtreeIds, toLoginRecord, type ItemRow, type ScopeInfo, type VaultData } from "./items";
import { addToScope, fingerprintOf, lookupRecipient, memoLookup, removeFromScope, shareFirst, type KeyCheck, type Recipient, type VerifyKeys } from "./scope-share";

/** At most this many items are shared in one sync (each is its own share, made one after the other). */
export const MAX_SYNC_ITEMS = 200;
/** Stopping a share replaces a key, so fewer of those at once. */
export const MAX_SYNC_REMOVALS = 50;

export const FIELD_LABEL: Record<ShareRuleCondition["field"], string> = { title: "Title", username: "Username", tag: "Tag", url: "Website" };
export const OP_LABEL: Record<ShareRuleCondition["op"], string> = { contains: "contains", is: "is", starts_with: "starts with" };

/** "Tag is prod, and Username contains svc-" */
export const describeConditions = (def: Pick<ShareRuleDef, "conditions" | "match">) =>
  def.conditions.map((c) => `${FIELD_LABEL[c.field]} ${OP_LABEL[c.op]} "${c.value}"`).join(def.match === "all" ? ", and " : ", or ");

const norm = (s: string) => s.trim().toLowerCase();
function test(value: string, c: ShareRuleCondition): boolean {
  const v = norm(value);
  const want = norm(c.value);
  return c.op === "is" ? v === want : c.op === "starts_with" ? v.startsWith(want) : v.includes(want);
}

/** Does an item match? Case does not matter; username and website come from template fields too. */
export function matchItem(def: Pick<ShareRuleDef, "conditions" | "match">, row: ItemRow, data: Pick<VaultData, "templates">): boolean {
  const rec = toLoginRecord(row, row.templateId ? (data.templates.get(row.templateId)?.def ?? null) : null);
  const one = (c: ShareRuleCondition) => {
    if (c.field === "tag") return (row.data.tags ?? []).some((t) => test(t, c));
    return test(c.field === "title" ? rec.title : c.field === "username" ? rec.username : rec.url, c);
  };
  return def.match === "all" ? def.conditions.every(one) : def.conditions.some(one);
}

/** The items a rule matches now: in its vault, or its folder and everything below. */
export function matchingItems(def: ShareRuleDef, data: VaultData): ItemRow[] {
  const inside = def.scope.kind === "folder" ? subtreeIds(data.folders, def.scope.folderId) : null;
  return [...data.items.values()].filter((r) => (!inside || (r.folderId !== null && inside.has(r.folderId))) && matchItem(def, r, data));
}

export interface SyncPlan {
  /** Items to share, with who still needs them (only those). */
  toShare: { row: ItemRow; scope: ScopeInfo | null; missing: ShareRuleRecipient[] }[];
  /** Items the rule shared that no longer match (or are gone from where it looks). */
  stale: { itemId: string; title: string; scope: ScopeInfo | null }[];
  /** Matching items everyone already has, through the vault, a shared folder or the item's own share. */
  covered: number;
}

/**
 * What a sync would do. People who can already open an item (vault members, members of a shared folder above it, or of
 * the item's own share) are not given it again.
 */
export function planSync(def: ShareRuleDef, shared: Set<string>, data: VaultData, vaultMembers: Set<string>): SyncPlan {
  const matches = matchingItems(def, data);
  const toShare: SyncPlan["toShare"] = [];
  let covered = 0;
  for (const row of matches) {
    const own = data.scopes.get(row.id);
    const scope = own && own.scopeType === "ITEM" ? own : null;
    const folder = folderScopeOf(data, row.folderId);
    const has = new Set([...vaultMembers, ...(folder?.members ?? []).map((m) => m.userId), ...(scope?.members ?? []).map((m) => m.userId)]);
    const missing = def.recipients.filter((r) => !has.has(r.userId));
    if (missing.length) toShare.push({ row, scope, missing });
    else covered++;
  }
  const now = new Set(matches.map((m) => m.id));
  const stale = [...shared]
    .filter((id) => !now.has(id))
    .map((id) => {
      const own = data.scopes.get(id);
      return { itemId: id, title: data.items.get(id)?.data.title ?? "(deleted item)", scope: own && own.scopeType === "ITEM" ? own : null };
    });
  return { toShare, stale, covered };
}

/** A recipient whose key is not the one pinned in the rule (the server handed out another): never shared with silently. */
export interface KeyProblem {
  recipient: ShareRuleRecipient;
  found: Recipient | null;
  now: string | null;
}

/** Looks up the rule's people and checks their keys against the pinned fingerprints, worked out in this browser. */
export async function checkRecipients(def: ShareRuleDef): Promise<{ ok: Map<string, Recipient>; problems: KeyProblem[] }> {
  const ok = new Map<string, Recipient>();
  const problems: KeyProblem[] = [];
  for (const r of def.recipients) {
    try {
      const found = await lookupRecipient(r.email);
      const now = await fingerprintOf(found);
      if (found.userId === r.userId && now === r.fingerprint) ok.set(r.userId, found);
      else problems.push({ recipient: r, found, now });
    } catch {
      // gone from the organization, or no longer able to receive shares
      problems.push({ recipient: r, found: null, now: null });
    }
  }
  return { ok, problems };
}

/**
 * For key replacements nobody is asked about (a sync, deleting a rule): a key not already matching a pin passes only
 * if it is the one this rule recorded for that person. The rule is encrypted under your Account Key, so the server
 * cannot plant a fingerprint in it.
 */
export const ruleVerifier =
  (def: Pick<ShareRuleDef, "recipients"> | null): VerifyKeys =>
  async (list) =>
    list.every((u) => def?.recipients.some((r) => r.userId === u.userId && r.fingerprint === u.fingerprint) ?? false);

/**
 * Shares what the plan says, one item at a time, then tells the server what the rule now shares (also when it stopped
 * part way, so a later sync carries on). Returns what was done.
 */
export async function executeSync(
  ruleId: string,
  vault: OpenedVault,
  data: VaultData,
  plan: SyncPlan,
  people: Map<string, Recipient>,
  options: { removeStale: boolean; ruleRecipients: string[]; check: KeyCheck; onProgress?: (done: number, total: number) => void },
): Promise<{ shared: number; removed: number; failed: { title: string; reason: string }[] }> {
  const added: string[] = [];
  const removed: string[] = [];
  const failed: { title: string; reason: string }[] = [];
  const work = plan.toShare.slice(0, MAX_SYNC_ITEMS);
  const drop = options.removeStale ? plan.stale.slice(0, MAX_SYNC_REMOVALS) : [];
  const total = work.length + drop.length;
  let done = 0;
  try {
    for (const { row, scope, missing } of work) {
      const ready = missing.filter((m) => people.has(m.userId));
      try {
        if (ready.length) {
          if (scope) for (const m of ready) await addToScope(data, scope, people.get(m.userId)!, m.level, m.expiresAt);
          else await shareFirst(vault, data, { scopeType: "ITEM", scopeId: row.id }, ready.map((m) => ({ who: people.get(m.userId)!, level: m.level, expiresAt: m.expiresAt })));
          added.push(row.id);
        }
      } catch (e) {
        failed.push({ title: row.data.title, reason: e instanceof Error ? e.message : "did not work" });
      }
      options.onProgress?.(++done, total);
    }
    // Only the rule's people lose these; anyone an item was shared with by hand keeps it.
    const ruleIds = new Set(options.ruleRecipients);
    const lookup = memoLookup();
    for (const s of drop) {
      try {
        const leaving = (s.scope?.members ?? []).map((m) => m.userId).filter((id) => ruleIds.has(id));
        if (s.scope && leaving.length) await removeFromScope(vault, data, s.scope, leaving, options.check, lookup);
        removed.push(s.itemId);
      } catch (e) {
        failed.push({ title: s.title, reason: e instanceof Error ? e.message : "did not work" });
      }
      options.onProgress?.(++done, total);
    }
  } finally {
    await api("POST", `/share-rules/${ruleId}/sync`, { added, removed }).catch(() => undefined);
  }
  return { shared: added.length, removed: removed.length, failed };
}
