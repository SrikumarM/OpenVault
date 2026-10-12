import { unwrap, wrap } from "./aead";
import { fromUtf8, utf8 } from "./encoding";
import { hkdf } from "./kdf";

/**
 * Sharing rules: "share the items of this vault (or folder) that match these conditions with these people".
 *
 * The conditions say something about the items (a tag, a username, part of a title), so they are encrypted. Not with the
 * vault key: rotating a vault key drops everything that only the old key opens, and a rule is its creator's own. They are
 * encrypted with a key derived from the creator's Account Key, which stays the same through password, passphrase and
 * recovery changes. Only the creator's browser can read a rule, and only it shares what matches (the server cannot).
 * Each recipient's key fingerprint is pinned inside, so a sync notices a key the server swapped.
 */

export const SHARE_RULE_FIELDS = ["title", "username", "tag", "url"] as const;
export type ShareRuleField = (typeof SHARE_RULE_FIELDS)[number];
export const SHARE_RULE_OPS = ["contains", "is", "starts_with"] as const;
export type ShareRuleOp = (typeof SHARE_RULE_OPS)[number];

export interface ShareRuleCondition {
  field: ShareRuleField;
  op: ShareRuleOp;
  value: string;
}

export interface ShareRuleRecipient {
  userId: string;
  email: string;
  /** The recipient's key fingerprint when the rule was made (or last confirmed). */
  fingerprint: string;
  level: "read" | "edit";
  expiresAt?: string | null;
}

export interface ShareRuleDef {
  name: string;
  /** The whole vault, or one folder and everything below it. */
  scope: { kind: "vault" } | { kind: "folder"; folderId: string };
  match: "all" | "any";
  conditions: ShareRuleCondition[];
  recipients: ShareRuleRecipient[];
}

export const MAX_RULE_CONDITIONS = 10;
const INFO_SHARE_RULE = "pm/share-rule/v1";
const ctx = (id: string, revision: number) => ({ resourceType: "share-rule", resourceId: id, revision });

const ruleKey = (accountKey: Uint8Array) => hkdf(accountKey, INFO_SHARE_RULE, 32);

/** Returns the first problem with a rule, or null. The server cannot check this (it cannot read it). */
export function validateShareRule(def: ShareRuleDef): string | null {
  if (!def.name.trim() || def.name.trim().length > 80) return "Give the rule a name (up to 80 characters).";
  if (def.conditions.length < 1) return "Add at least one condition.";
  if (def.conditions.length > MAX_RULE_CONDITIONS) return `A rule can have at most ${MAX_RULE_CONDITIONS} conditions.`;
  for (const c of def.conditions) {
    if (!SHARE_RULE_FIELDS.includes(c.field) || !SHARE_RULE_OPS.includes(c.op)) return "A condition is not valid.";
    if (!c.value.trim() || c.value.length > 200) return "Every condition needs a value (up to 200 characters).";
  }
  if (def.recipients.length < 1) return "Choose who to share with.";
  if (def.recipients.length > 20) return "A rule can share with at most 20 people.";
  return null;
}

/** Bound to the rule's id and revision, so a stored rule cannot be swapped for another or an older one. */
export async function encryptShareRule(accountKey: Uint8Array, id: string, revision: number, def: ShareRuleDef): Promise<string> {
  return wrap(await ruleKey(accountKey), utf8(JSON.stringify(def)), "ak-rule", ctx(id, revision));
}

export async function decryptShareRule(accountKey: Uint8Array, rule: { id: string; revision: number; ruleCt: string }): Promise<ShareRuleDef> {
  return JSON.parse(fromUtf8(await unwrap(await ruleKey(accountKey), rule.ruleCt, ctx(rule.id, rule.revision)))) as ShareRuleDef;
}
