import { decodePayload, open, seal, unwrap, wrap, type Payload } from "./aead";
import { openSealed, sealToPublicKey } from "./asymmetric";
import { fromB64u, fromUtf8, randomBytes, toB64u, utf8 } from "./encoding";
import type { AttachmentMeta, EncryptedAttachment, ItemCrypto } from "./vault";
import { validateTemplate, type TemplateDef } from "./template";

/**
 * Scope keys: sharing a folder or a single item without sharing the vault.
 *
 * A shared folder or item gets its own random key. Everything inside it (item keys, earlier versions, file keys,
 * folder names) is wrapped by that key instead of the vault key. The scope key itself is wrapped by its parent (the
 * nearest shared folder above it, or the vault key), so vault members still reach everything, and it is sealed to
 * each recipient's public key, so a recipient can open exactly that subtree and nothing else.
 *
 * Every ciphertext names the key that made it in its header ("vk:3" for vault key version 3, "sk:<scope id>:2" for
 * scope key version 2), so a reader only needs a keyring (key id -> key) to decrypt anything it has a key for.
 */

/** Key id -> key. Vault keys are "vk:N", scope keys "sk:<scopeKeyId>:N". */
export type Keyring = Map<string, Uint8Array>;

export const vaultKid = (keyVersion: number) => `vk:${keyVersion}`;
export const scopeKid = (scopeKeyId: string, keyVersion: number) => `sk:${scopeKeyId}:${keyVersion}`;
/** The key id written in a ciphertext's header (not secret). */
export const kidOf = (encoded: string): string => decodePayload(encoded).kid;
/** The version number at the end of a key id. */
export const versionOfKid = (kid: string): number => Number(kid.split(":").pop());

export function keyringFromVault(keys: Map<number, Uint8Array>): Keyring {
  return new Map([...keys].map(([v, k]) => [vaultKid(v), k]));
}

function keyFor(ring: Keyring, kid: string): Uint8Array {
  const k = ring.get(kid);
  if (!k) throw new Error("missing key " + kid.split(":")[0]);
  return k;
}

const json = (v: unknown) => utf8(JSON.stringify(v));
const parse = <T>(b: Uint8Array): T => JSON.parse(fromUtf8(b)) as T;
const scopeKeyCtx = (scopeKeyId: string, keyVersion: number) => ({ resourceType: "scope-key", resourceId: scopeKeyId, revision: keyVersion });
const itemDekCtx = (itemId: string, revision: number) => ({ resourceType: "item-dek", resourceId: itemId, revision });
const folderNameCtx = (folderId: string, revision: number) => ({ resourceType: "folder-name", resourceId: folderId, revision });
const attKeyCtx = (id: string) => ({ resourceType: "attachment-key", resourceId: id });
const scopeTemplateCtx = (scopeKeyId: string, templateId: string, keyVersion: number) => ({ resourceType: "scope-template", resourceId: templateId, fieldId: scopeKeyId, revision: keyVersion });

// ---- scope keys ----

export const newScopeKey = (): Uint8Array => randomBytes(32);

/** The scope key wrapped by its parent key (a vault key or the enclosing scope's key). */
export const wrapScopeKey = (parentKey: Uint8Array, parentKid: string, scopeKeyId: string, keyVersion: number, scopeKey: Uint8Array): Promise<string> =>
  wrap(parentKey, scopeKey, parentKid, scopeKeyCtx(scopeKeyId, keyVersion));

/** The scope key sealed to a recipient's public key; bound to the scope and its version. */
export const sealScopeKeyFor = (scopeKeyId: string, keyVersion: number, scopeKey: Uint8Array, recipientPublicKey: Uint8Array): Promise<string> =>
  sealToPublicKey(recipientPublicKey, scopeKey, scopeKeyCtx(scopeKeyId, keyVersion));

export interface ScopeKeyRef {
  id: string;
  keyVersion: number;
  /** Wrapped by the parent key; absent when the reader only has an envelope (a recipient whose share starts here). */
  parentWrap?: string | null;
}

/**
 * Adds every scope key the reader can reach to the keyring: first the ones sealed to them, then, repeatedly, those
 * whose parent key is already in the ring (nested shared folders). Keys it cannot reach are simply left out.
 */
export async function openScopeKeys(
  ring: Keyring,
  scopes: ScopeKeyRef[],
  envelopes: { scopeKeyId: string; keyVersion: number; envelope: string }[] = [],
  me?: { privateKey: Uint8Array; publicKey: Uint8Array },
): Promise<Keyring> {
  if (me) {
    for (const e of envelopes) {
      try {
        ring.set(scopeKid(e.scopeKeyId, e.keyVersion), await openSealed(me.privateKey, me.publicKey, e.envelope, scopeKeyCtx(e.scopeKeyId, e.keyVersion)));
      } catch {
        /* an envelope for another key version, or a broken one: skip it */
      }
    }
  }
  for (let progress = true; progress; ) {
    progress = false;
    for (const s of scopes) {
      const kid = scopeKid(s.id, s.keyVersion);
      if (ring.has(kid) || !s.parentWrap) continue;
      const parent = ring.get(kidOf(s.parentWrap));
      if (!parent) continue;
      ring.set(kid, await unwrap(parent, s.parentWrap, scopeKeyCtx(s.id, s.keyVersion)));
      progress = true;
    }
  }
  return ring;
}

// ---- data under any key in the ring ----

/** Like `encryptItem`, but under any key: the vault key ("vk:N") or a scope key ("sk:..."). */
export async function encryptItemWith(key: Uint8Array, kid: string, itemId: string, revision: number, data: unknown): Promise<ItemCrypto> {
  const dek = randomBytes(32);
  return {
    keyVersion: versionOfKid(kid),
    wrappedDek: await wrap(key, dek, kid, itemDekCtx(itemId, revision)),
    payloadCt: await wrap(dek, json(data), "dek", { resourceType: "item", resourceId: itemId, revision }),
  };
}

/** Decrypts an item with whichever key its header names. */
export async function decryptItemWith<T>(ring: Keyring, item: { id: string; revision: number; wrappedDek: string; payloadCt: string }): Promise<T> {
  const dek = await unwrap(keyFor(ring, kidOf(item.wrappedDek)), item.wrappedDek, itemDekCtx(item.id, item.revision));
  return parse<T>(await unwrap(dek, item.payloadCt, { resourceType: "item", resourceId: item.id, revision: item.revision }));
}

export const encryptFolderNameWith = (key: Uint8Array, kid: string, folderId: string, revision: number, name: string): Promise<string> =>
  wrap(key, utf8(name), kid, folderNameCtx(folderId, revision));

export async function decryptFolderNameWith(ring: Keyring, f: { id: string; revision: number }, nameCt: string): Promise<string> {
  return fromUtf8(await unwrap(keyFor(ring, kidOf(nameCt)), nameCt, folderNameCtx(f.id, f.revision)));
}

export async function encryptAttachmentWith(key: Uint8Array, kid: string, id: string, data: Uint8Array, meta: AttachmentMeta): Promise<EncryptedAttachment> {
  const fileKey = randomBytes(32);
  const sealed = await seal(fileKey, data, "fk", { resourceType: "attachment", resourceId: id });
  const nonce = fromB64u(sealed.nonce);
  const ct = fromB64u(sealed.ct);
  const content = new Uint8Array(nonce.length + ct.length);
  content.set(nonce, 0);
  content.set(ct, nonce.length);
  return {
    keyVersion: versionOfKid(kid),
    wrappedKey: await wrap(key, fileKey, kid, attKeyCtx(id)),
    metaCt: await wrap(fileKey, json(meta), "fk", { resourceType: "attachment-meta", resourceId: id }),
    content,
  };
}

async function fileKeyOf(ring: Keyring, a: { id: string; wrappedKey: string }): Promise<Uint8Array> {
  return unwrap(keyFor(ring, kidOf(a.wrappedKey)), a.wrappedKey, attKeyCtx(a.id));
}

export async function decryptAttachmentMetaWith(ring: Keyring, a: { id: string; wrappedKey: string; metaCt: string }): Promise<AttachmentMeta> {
  return parse<AttachmentMeta>(await unwrap(await fileKeyOf(ring, a), a.metaCt, { resourceType: "attachment-meta", resourceId: a.id }));
}

export async function decryptAttachmentContentWith(ring: Keyring, a: { id: string; wrappedKey: string }, content: Uint8Array): Promise<Uint8Array> {
  if (content.length < 12 + 16) throw new Error("decryption failed");
  const payload: Payload = { v: 1, alg: "A256GCM", kid: "fk", nonce: toB64u(content.slice(0, 12)), ct: toB64u(content.slice(12)) };
  return open(await fileKeyOf(ring, a), payload, { resourceType: "attachment", resourceId: a.id });
}

/** A copy of a template for the people a scope is shared with (they cannot read the vault's own copy). */
export const encryptScopeTemplate = (scopeKey: Uint8Array, scopeKeyId: string, keyVersion: number, templateId: string, def: TemplateDef): Promise<string> =>
  wrap(scopeKey, json(def), scopeKid(scopeKeyId, keyVersion), scopeTemplateCtx(scopeKeyId, templateId, keyVersion));

export async function decryptScopeTemplate(ring: Keyring, scopeKeyId: string, templateId: string, definitionCt: string): Promise<TemplateDef> {
  const kid = kidOf(definitionCt);
  const def = parse<TemplateDef>(await unwrap(keyFor(ring, kid), definitionCt, scopeTemplateCtx(scopeKeyId, templateId, versionOfKid(kid))));
  const problem = validateTemplate(def);
  if (problem) throw new Error(problem);
  return def;
}

// ---- moving a subtree from one key to another (share, stop sharing, rotate) ----

/** Everything a scope's key protects, as the server lists it (`GET .../governed`). */
export interface Governed {
  items: { id: string; revision: number; wrappedDek: string }[];
  versions: { id: string; itemId: string; revision: number; wrappedDek: string }[];
  attachments: { id: string; wrappedKey: string }[];
  folders: { id: string; revision: number; nameCt: string }[];
  /** Shared folders or items directly inside, whose keys are wrapped by this one. */
  scopes: { id: string; keyVersion: number; parentWrap: string }[];
}

export interface Rewrapped {
  items: { id: string; baseRevision: number; wrappedDek: string }[];
  versions: { id: string; wrappedDek: string }[];
  attachments: { id: string; wrappedKey: string }[];
  folders: { id: string; baseRevision: number; nameCt: string }[];
  scopes: { id: string; parentWrap: string }[];
}

/**
 * Re-wraps the small keys of a subtree (never the payloads) from whatever key they are under now to `toKey`/`toKid`.
 * The reader must hold the current keys in `ring`.
 */
export async function rewrapGoverned(ring: Keyring, g: Governed, toKey: Uint8Array, toKid: string): Promise<Rewrapped> {
  const move = async (ct: string, ctx: Parameters<typeof wrap>[3]) => wrap(toKey, await unwrap(keyFor(ring, kidOf(ct)), ct, ctx), toKid, ctx);
  return {
    items: await Promise.all(g.items.map(async (i) => ({ id: i.id, baseRevision: i.revision, wrappedDek: await move(i.wrappedDek, itemDekCtx(i.id, i.revision)) }))),
    versions: await Promise.all(g.versions.map(async (v) => ({ id: v.id, wrappedDek: await move(v.wrappedDek, itemDekCtx(v.itemId, v.revision)) }))),
    attachments: await Promise.all(g.attachments.map(async (a) => ({ id: a.id, wrappedKey: await move(a.wrappedKey, attKeyCtx(a.id)) }))),
    folders: await Promise.all(g.folders.map(async (f) => ({ id: f.id, baseRevision: f.revision, nameCt: await move(f.nameCt, folderNameCtx(f.id, f.revision)) }))),
    scopes: await Promise.all(g.scopes.map(async (s) => ({ id: s.id, parentWrap: await move(s.parentWrap, scopeKeyCtx(s.id, s.keyVersion)) }))),
  };
}

export const randomScopeKeyId = (): string => crypto.randomUUID();

// ---- moving an item to another vault ----

/** The small keys of one item, as the server lists them (`GET /items/:id/keys`). */
export interface ItemKeys {
  item: { id: string; revision: number; wrappedDek: string };
  versions: { id: string; itemId: string; revision: number; wrappedDek: string }[];
  attachments: { id: string; wrappedKey: string }[];
}

/**
 * Re-wraps an item's key, the keys of its earlier versions and of its files under another vault's key. Payloads are not
 * bound to a vault, so nothing else changes: the server swaps these and moves the rows.
 */
export async function rewrapItemForVault(ring: Keyring, keys: ItemKeys, toKey: Uint8Array, toKid: string) {
  const r = await rewrapGoverned(ring, { items: [keys.item], versions: keys.versions, attachments: keys.attachments, folders: [], scopes: [] }, toKey, toKid);
  return { wrappedDek: r.items[0]!.wrappedDek, versions: r.versions, attachments: r.attachments };
}
