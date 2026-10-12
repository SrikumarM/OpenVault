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
  type OpenedVault,
} from "@pm/crypto";
import { api } from "./api";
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
        publicKeyFingerprint: p.who.publicKeyFingerprint,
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
    publicKeyFingerprint: who.publicKeyFingerprint,
    level,
    ...(expiresAt ? { expiresAt } : {}),
  });
}

/**
 * Removes people, then replaces the key once so the copies they had stop opening anything new. When nobody is left the
 * share ends: everything goes back under the key above it.
 */
export async function removeFromScope(
  vault: OpenedVault,
  data: VaultData,
  scope: ScopeInfo,
  userIds: string | string[],
  lookup: (email: string) => Promise<Recipient> = lookupRecipient,
): Promise<"ended" | "rotated"> {
  const t: ShareTarget = { scopeType: scope.scopeType, scopeId: scope.scopeId };
  const gone = new Set(Array.isArray(userIds) ? userIds : [userIds]);
  for (const id of gone) await api("DELETE", `/scopes/${scope.id}/members/${id}`);
  const g = await governed(vault, t);
  const remaining = scope.members.filter((m) => !gone.has(m.userId));
  if (!remaining.length) {
    await api("DELETE", `/scopes/${scope.id}`, { rewrap: await rewrapGoverned(data.ring, g, keyOf(data, g.parentKid), g.parentKid) });
    return "ended";
  }
  const v = scope.keyVersion + 1;
  const key = newScopeKey();
  const kid = scopeKid(scope.id, v);
  const envelopes = await Promise.all(remaining.map(async (m) => ({ userId: m.userId, envelope: await sealScopeKeyFor(scope.id, v, key, fromB64u((await lookup(m.email)).publicKey)) })));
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
