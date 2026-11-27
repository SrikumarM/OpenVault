import {
  decryptScopeTemplate,
  encryptScopeTemplate,
  fingerprint,
  fromB64u,
  newScopeKey,
  rewrapGoverned,
  scopeKid,
  sealScopeKeyFor,
  wrapScopeKey,
  type Governed,
  type KeyPins,
  type OpenedVault,
} from "@pm/crypto";
import { api, ApiError } from "./api";
import { loadPins } from "./key-pins";
import { effectiveTemplateId, subtreeIds, type ScopeInfo, type VaultData } from "./items";

/** A colleague as the server describes them, with the public key their share key is sealed to. */
export interface Recipient {
  userId: string;
  email: string;
  publicKey: string;
  publicKeyFingerprint: string;
}
export interface ShareTarget {
  scopeType: "FOLDER" | "ITEM";
  scopeId: string;
}
export type Level = "read" | "edit";
type GovernedReply = Governed & { parentKid: string; existing: { id: string; keyVersion: number } | null; templates: { templateId: string; definitionCt: string }[] };

export const lookupRecipient = (email: string) => api<Recipient>("GET", `/users/lookup?email=${encodeURIComponent(email)}`);

/** The fingerprint of the key the server handed out, worked out here (so a swapped key cannot hide behind its label). */
export const fingerprintOf = (who: Recipient) => fingerprint(fromB64u(who.publicKey));

/** A found colleague with the fingerprint worked out here, and how it compares with the one you checked before. */
export async function checkFound(accountKey: Uint8Array, who: Recipient): Promise<Recipient & { fp: string; changed: boolean; known: boolean }> {
  const fp = await fingerprintOf(who);
  const pin = (await loadPins(accountKey))[who.userId];
  return { ...who, fp, changed: !!pin && pin !== fp, known: pin === fp };
}

/** One lookup per address for a whole batch (many removals in a row would otherwise hit the rate limit). */
export function memoLookup(): (email: string) => Promise<Recipient> {
  const seen = new Map<string, Promise<Recipient>>();
  return (email) => {
    let p = seen.get(email);
    if (!p) {
      seen.set(email, (p = lookupRecipient(email)));
      // Only "not found" is remembered; a rate limit or network error may pass by the next item.
      p.catch((e) => !(e instanceof ApiError && e.status === 404) && seen.delete(email));
    }
    return p;
  };
}

/** Someone whose key you have not checked, or whose key changed since you did. */
export interface UnverifiedKey {
  userId: string;
  email: string;
  fingerprint: string;
  changed: boolean;
}
/** Shown the people whose keys are not checked; true means go ahead (and an interactive caller pins them). */
export type VerifyKeys = (unverified: UnverifiedKey[]) => Promise<boolean>;
export interface KeyCheck {
  /** You: sealed to the public key worked out from your own private key, never the server's copy. */
  self: { email: string; publicKey: Uint8Array };
  pins: KeyPins;
  verify: VerifyKeys;
}
export const KEY_NOT_VERIFIED = "Key not verified, so nobody was removed.";

/**
 * The keys a replaced key is sealed to, all settled before anything changes: yours from your private key, everyone
 * else's fetched once and compared with your pins; the ones that do not match go to `verify`. Throws (with nothing
 * removed yet) when a key is refused or cannot be found.
 */
export async function checkKeys<T extends { userId: string; email: string }>(
  people: T[],
  keyOf: (m: T) => Promise<{ userId: string; publicKey: string | null }>,
  check: KeyCheck,
): Promise<Map<string, Uint8Array>> {
  const keys = new Map<string, Uint8Array>();
  const unverified: UnverifiedKey[] = [];
  for (const m of people) {
    if (m.email.toLowerCase() === check.self.email.toLowerCase()) {
      keys.set(m.userId, check.self.publicKey);
      continue;
    }
    let found: { userId: string; publicKey: string | null };
    try {
      found = await keyOf(m);
    } catch (e) {
      // Their key is needed for the new key and the server takes no rotation that leaves anyone out: stop first.
      if (e instanceof ApiError && e.status === 404) throw new Error(`${m.email} can no longer receive shares, so the key cannot be replaced. Nobody was removed; remove them too, or try again later.`);
      throw e;
    }
    if (found.userId !== m.userId || !found.publicKey) throw new Error(`No usable key for ${m.email}. Nobody was removed.`);
    const raw = fromB64u(found.publicKey);
    const fp = await fingerprint(raw);
    const pin = check.pins[m.userId];
    if (pin !== fp) unverified.push({ userId: m.userId, email: m.email, fingerprint: fp, changed: !!pin });
    keys.set(m.userId, raw);
  }
  if (unverified.length && !(await check.verify(unverified))) throw new Error(KEY_NOT_VERIFIED);
  return keys;
}

const governed = (vault: OpenedVault, t: ShareTarget) => api<GovernedReply>("GET", `/vaults/${vault.id}/governed?scopeType=${t.scopeType}&scopeId=${t.scopeId}`);
function keyOf(data: VaultData, kid: string): Uint8Array {
  const k = data.ring.get(kid);
  if (!k) throw new Error("The key above this folder or item is not available here");
  return k;
}

/** Templates the recipients need to show the fields of what is shared (they cannot read the vault's own copies). */
export function templateIdsFor(vault: OpenedVault, data: VaultData, t: ShareTarget): string[] {
  const ids = new Set<string>();
  if (t.scopeType === "ITEM") {
    const tpl = data.items.get(t.scopeId)?.templateId;
    if (tpl) ids.add(tpl);
  } else {
    const inside = subtreeIds(data.folders, t.scopeId);
    for (const i of data.items.values()) if (i.folderId && inside.has(i.folderId) && i.templateId) ids.add(i.templateId);
    for (const f of data.folders.values()) if (inside.has(f.id) && f.templateId) ids.add(f.templateId);
    const eff = effectiveTemplateId(data.folders, vault.templateId, t.scopeId);
    if (eff) ids.add(eff);
  }
  return [...ids].filter((id) => data.templates.has(id));
}

/**
 * The first share of a folder or an item: a new key for it, everything inside moved under that key, and the key sealed
 * to each person. All in this browser; the server receives wrapped keys only.
 */
export async function shareFirst(vault: OpenedVault, data: VaultData, t: ShareTarget, people: { who: Recipient; level: Level; expiresAt?: string | null }[]): Promise<void> {
  const g = await governed(vault, t);
  const id = crypto.randomUUID();
  const key = newScopeKey();
  const kid = scopeKid(id, 1);
  await api("POST", `/vaults/${vault.id}/scopes`, {
    id,
    scopeType: t.scopeType,
    scopeId: t.scopeId,
    parentWrap: await wrapScopeKey(keyOf(data, g.parentKid), g.parentKid, id, 1, key),
    rewrap: await rewrapGoverned(data.ring, g, key, kid),
    templates: await Promise.all(templateIdsFor(vault, data, t).map(async (tpl) => ({ templateId: tpl, definitionCt: await encryptScopeTemplate(key, id, 1, tpl, data.templates.get(tpl)!.def) }))),
    recipients: await Promise.all(
      people.map(async (p) => ({
        userId: p.who.userId,
        envelope: await sealScopeKeyFor(id, 1, key, fromB64u(p.who.publicKey)),
        publicKeyFingerprint: await fingerprintOf(p.who),
        level: p.level,
        ...(p.expiresAt ? { expiresAt: p.expiresAt } : {}),
      })),
    ),
  });
}

/** One more person for something already shared: its key, sealed to them. */
export async function addToScope(data: VaultData, scope: Pick<ScopeInfo, "id" | "keyVersion">, who: Recipient, level: Level, expiresAt?: string | null): Promise<void> {
  const key = data.ring.get(scopeKid(scope.id, scope.keyVersion));
  if (!key) throw new Error("The key of this share is not available here");
  await api("POST", `/scopes/${scope.id}/members`, {
    userId: who.userId,
    envelope: await sealScopeKeyFor(scope.id, scope.keyVersion, key, fromB64u(who.publicKey)),
    publicKeyFingerprint: await fingerprintOf(who),
    level,
    ...(expiresAt ? { expiresAt } : {}),
  });
}

/**
 * Removes people, then replaces the key once so the copies they had stop opening anything new. When nobody is left the
 * share ends: everything goes back under the key above it. The keys of those who stay are checked (`check`) before
 * anyone is removed, so a refusal or a missing key leaves the share as it was.
 */
export async function removeFromScope(
  vault: OpenedVault,
  data: VaultData,
  scope: ScopeInfo,
  userIds: string | string[],
  check: KeyCheck,
  lookup: (email: string) => Promise<Recipient> = lookupRecipient,
): Promise<"ended" | "rotated"> {
  const t: ShareTarget = { scopeType: scope.scopeType, scopeId: scope.scopeId };
  const gone = new Set(Array.isArray(userIds) ? userIds : [userIds]);
  const remaining = scope.members.filter((m) => !gone.has(m.userId));
  const keys = remaining.length ? await checkKeys(remaining, (m) => lookup(m.email), check) : null;
  const g = await governed(vault, t);
  for (const id of gone) await api("DELETE", `/scopes/${scope.id}/members/${id}`);
  if (!keys) {
    await api("DELETE", `/scopes/${scope.id}`, { rewrap: await rewrapGoverned(data.ring, g, keyOf(data, g.parentKid), g.parentKid) });
    return "ended";
  }
  const v = scope.keyVersion + 1;
  const key = newScopeKey();
  const kid = scopeKid(scope.id, v);
  const envelopes = await Promise.all(remaining.map(async (m) => ({ userId: m.userId, envelope: await sealScopeKeyFor(scope.id, v, key, keys.get(m.userId)!) })));
  const templates = await Promise.all(
    g.templates.map(async (tpl) => ({ templateId: tpl.templateId, definitionCt: await encryptScopeTemplate(key, scope.id, v, tpl.templateId, await decryptScopeTemplate(data.ring, scope.id, tpl.templateId, tpl.definitionCt)) })),
  );
  await api("POST", `/scopes/${scope.id}/rotate`, {
    newKeyVersion: v,
    parentWrap: await wrapScopeKey(keyOf(data, g.parentKid), g.parentKid, scope.id, v, key),
    envelopes,
    rewrap: await rewrapGoverned(data.ring, g, key, kid),
    templates,
  });
  return "rotated";
}

/** Stops sharing a folder or an item altogether: everything inside goes back under the key above it. */
export async function stopSharing(vault: OpenedVault, data: VaultData, scope: Pick<ScopeInfo, "id" | "scopeType" | "scopeId">): Promise<void> {
  const g = await governed(vault, { scopeType: scope.scopeType, scopeId: scope.scopeId });
  await api("DELETE", `/scopes/${scope.id}`, { rewrap: await rewrapGoverned(data.ring, g, keyOf(data, g.parentKid), g.parentKid) });
}
