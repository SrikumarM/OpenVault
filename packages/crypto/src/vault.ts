import { decodePayload, open, seal, unwrap, wrap, type Payload } from "./aead";
import { openSealed, sealToPublicKey } from "./asymmetric";
import { fromB64u, fromUtf8, randomBytes, toB64u, utf8 } from "./encoding";
import { decryptTemplate, encryptTemplate } from "./template";

/** Everything here runs on the client. The server only ever sees the returned ciphertext strings. */

const vaultKeyCtx = (vaultId: string, keyVersion: number) => ({ resourceType: "vault-key", resourceId: vaultId, revision: keyVersion });
const kid = (keyVersion: number) => `vk:${keyVersion}`;
const json = (v: unknown) => utf8(JSON.stringify(v));
const parse = <T>(b: Uint8Array): T => JSON.parse(fromUtf8(b)) as T;

/** One of a few muted tints that tell vaults apart (never a status colour). */
export const VAULT_COLORS = ["slate", "teal", "moss", "ochre", "plum", "rust"] as const;
export type VaultColor = (typeof VAULT_COLORS)[number];

export interface VaultMeta {
  name: string;
  color?: VaultColor;
  description?: string;
  /** "lucide:<Name>" (built in) or "org:<id>" (the organization's library); encrypted like the rest. */
  icon?: string;
}

export interface CreatedVault {
  vaultKey: Uint8Array;
  /** POST /vaults body. */
  request: { id: string; metaCt: string; envelope: string };
}

export async function createVault(id: string, ownerPublicKey: Uint8Array, meta: VaultMeta): Promise<CreatedVault> {
  const vaultKey = randomBytes(32);
  return {
    vaultKey,
    request: {
      id,
      metaCt: await wrap(vaultKey, json(meta), kid(1), { resourceType: "vault-meta", resourceId: id, revision: 1 }),
      envelope: await sealToPublicKey(ownerPublicKey, vaultKey, vaultKeyCtx(id, 1)),
    },
  };
}

/** The encrypted name for a rename. Sealed with the vault's current key version, exactly like the name written at creation. */
export const encryptVaultMeta = (vaultKey: Uint8Array, keyVersion: number, vaultId: string, meta: VaultMeta): Promise<string> =>
  wrap(vaultKey, json(meta), kid(keyVersion), { resourceType: "vault-meta", resourceId: vaultId, revision: keyVersion });

export interface ServerVault {
  id: string;
  kind?: "STANDARD" | "LIBRARY";
  metaCt: string;
  /** Live items in it. */
  items?: number;
  createdAt?: string;
  templateId?: string | null;
  /** Whether the caller created it, and how many people can open it. */
  owner?: boolean;
  /** Who owns it (shown for vaults shared with you). */
  ownerEmail?: string | null;
  members?: number;
  envelopes: { keyVersion: number; envelope: string }[];
}

export interface OpenedVault {
  id: string;
  kind: "STANDARD" | "LIBRARY";
  meta: VaultMeta;
  items?: number;
  createdAt?: string;
  /** Template for items that are not in a folder with its own template. */
  templateId?: string | null;
  owner?: boolean;
  ownerEmail?: string | null;
  members?: number;
  /** keyVersion -> vault key. Several exist after a rotation. */
  keys: Map<number, Uint8Array>;
}

export async function openVault(privateKey: Uint8Array, publicKey: Uint8Array, v: ServerVault): Promise<OpenedVault> {
  const keys = new Map<number, Uint8Array>();
  for (const e of v.envelopes) {
    keys.set(e.keyVersion, await openSealed(privateKey, publicKey, e.envelope, vaultKeyCtx(v.id, e.keyVersion)));
  }
  const first = v.envelopes[0];
  if (!first) throw new Error("no key envelope for this vault");
  const meta = parse<VaultMeta>(await unwrap(keys.get(first.keyVersion)!, v.metaCt, { resourceType: "vault-meta", resourceId: v.id, revision: first.keyVersion }));
  return {
    id: v.id,
    kind: v.kind ?? "STANDARD",
    meta,
    keys,
    templateId: v.templateId ?? null,
    owner: v.owner ?? true,
    ownerEmail: v.ownerEmail ?? null,
    members: v.members ?? 1,
    items: v.items,
    createdAt: v.createdAt,
  };
}

export interface ItemCrypto {
  wrappedDek: string;
  payloadCt: string;
  keyVersion: number;
}

/**
 * Each revision gets a fresh random DEK wrapped by the vault key. The revision number is
 * bound into both ciphertexts, so an old version cannot be replayed as a newer one.
 */
export async function encryptItem(
  vaultKey: Uint8Array,
  keyVersion: number,
  itemId: string,
  revision: number,
  data: unknown,
): Promise<ItemCrypto> {
  const dek = randomBytes(32);
  return {
    keyVersion,
    wrappedDek: await wrap(vaultKey, dek, kid(keyVersion), { resourceType: "item-dek", resourceId: itemId, revision }),
    payloadCt: await wrap(dek, json(data), "dek", { resourceType: "item", resourceId: itemId, revision }),
  };
}

export async function decryptItem<T>(
  keys: Map<number, Uint8Array>,
  item: { id: string; revision: number; keyVersion: number; wrappedDek: string; payloadCt: string },
): Promise<T> {
  const vk = keys.get(item.keyVersion);
  if (!vk) throw new Error("missing vault key version");
  const dek = await unwrap(vk, item.wrappedDek, { resourceType: "item-dek", resourceId: item.id, revision: item.revision });
  return parse<T>(await unwrap(dek, item.payloadCt, { resourceType: "item", resourceId: item.id, revision: item.revision }));
}

export const encryptFolderName = (vaultKey: Uint8Array, keyVersion: number, folderId: string, revision: number, name: string) =>
  wrap(vaultKey, utf8(name), kid(keyVersion), { resourceType: "folder-name", resourceId: folderId, revision });

/** The key version is recorded in the payload header (kid "vk:N"), so folders need no extra column. */
export async function decryptFolderName(
  keys: Map<number, Uint8Array>,
  f: { id: string; revision: number },
  nameCt: string,
): Promise<string> {
  const keyVersion = Number(decodePayload(nameCt).kid.split(":")[1]);
  const vk = keys.get(keyVersion);
  if (!vk) throw new Error("missing vault key version");
  return fromUtf8(await unwrap(vk, nameCt, { resourceType: "folder-name", resourceId: f.id, revision: f.revision }));
}

/** Seals the vault key to another member's public key (share). The envelope is bound to the vault id and key version. */
export const sealVaultKeyFor = (vaultId: string, keyVersion: number, vaultKey: Uint8Array, recipientPublicKey: Uint8Array) =>
  sealToPublicKey(recipientPublicKey, vaultKey, vaultKeyCtx(vaultId, keyVersion));

export interface RotationInput {
  vaultId: string;
  meta: VaultMeta;
  /** All vault keys the client currently holds (keyVersion -> key). */
  keys: Map<number, Uint8Array>;
  items: { id: string; revision: number; keyVersion: number; wrappedDek: string }[];
  folders: { id: string; revision: number; nameCt: string }[];
  attachments?: { id: string; keyVersion: number; wrappedKey: string }[];
  /** Item history and recycle-bin rows (each is an old revision of an item, wrapped by some vault key version). */
  versions?: { id: string; itemId: string; revision: number; keyVersion: number; wrappedDek: string }[];
  /** Template definitions, which are encrypted under the vault key like folder names. */
  templates?: { id: string; revision: number; definitionCt: string }[];
  /** Remaining members, including the caller. */
  members: { userId: string; publicKey: Uint8Array }[];
  newKeyVersion: number;
  /**
   * Keys of shared folders and items. Those directly under the vault key are re-wrapped; what is under a shared
   * folder or item's own key (rows whose header names "sk:...") is left alone, since that key does not change.
   */
  scopeKeys?: { id: string; keyVersion: number; parentWrap: string }[];
}

/** True for ciphertext under a vault key ("vk:N"); shared folders and items use "sk:..." keys. */
const underVaultKey = (ct: string) => decodePayload(ct).kid.startsWith("vk:");

/**
 * Builds the POST /vaults/:id/rotate body: a fresh vault key, every item key and folder name re-wrapped under
 * it, and one envelope per remaining member. Item payloads are untouched (they are encrypted by the item key).
 */
export async function rotateVaultKey(input: RotationInput): Promise<{ vaultKey: Uint8Array; request: RotateRequest }> {
  const vaultKey = randomBytes(32);
  const v = input.newKeyVersion;
  const items = [];
  for (const i of input.items.filter((x) => underVaultKey(x.wrappedDek))) {
    const old = input.keys.get(i.keyVersion);
    if (!old) throw new Error("missing vault key version");
    const ctx = { resourceType: "item-dek", resourceId: i.id, revision: i.revision };
    const dek = await unwrap(old, i.wrappedDek, ctx);
    items.push({ id: i.id, baseRevision: i.revision, wrappedDek: await wrap(vaultKey, dek, kid(v), ctx) });
  }
  const versions = [];
  for (const x of (input.versions ?? []).filter((v) => underVaultKey(v.wrappedDek))) {
    const old = input.keys.get(x.keyVersion);
    if (!old) throw new Error("missing vault key version");
    // An old version is bound to the revision it was written at, which is not the item's current revision.
    const ctx = { resourceType: "item-dek", resourceId: x.itemId, revision: x.revision };
    versions.push({ id: x.id, wrappedDek: await wrap(vaultKey, await unwrap(old, x.wrappedDek, ctx), kid(v), ctx) });
  }
  const folders = [];
  for (const f of input.folders.filter((x) => underVaultKey(x.nameCt))) {
    const name = await decryptFolderName(input.keys, f, f.nameCt);
    folders.push({ id: f.id, baseRevision: f.revision, nameCt: await encryptFolderName(vaultKey, v, f.id, f.revision, name) });
  }
  const templates = [];
  for (const t of input.templates ?? []) {
    const def = await decryptTemplate(input.keys, t, t.definitionCt);
    templates.push({ id: t.id, baseRevision: t.revision, definitionCt: await encryptTemplate(vaultKey, v, t.id, t.revision, def) });
  }
  const attachments = [];
  for (const a of (input.attachments ?? []).filter((x) => underVaultKey(x.wrappedKey))) {
    const old = input.keys.get(a.keyVersion);
    if (!old) throw new Error("missing vault key version");
    const ctx = { resourceType: "attachment-key", resourceId: a.id };
    attachments.push({ id: a.id, wrappedKey: await wrap(vaultKey, await unwrap(old, a.wrappedKey, ctx), kid(v), ctx) });
  }
  const scopeKeys = [];
  for (const sk of (input.scopeKeys ?? []).filter((x) => underVaultKey(x.parentWrap))) {
    const ctx = { resourceType: "scope-key", resourceId: sk.id, revision: sk.keyVersion };
    const old = input.keys.get(Number(decodePayload(sk.parentWrap).kid.split(":")[1]));
    if (!old) throw new Error("missing vault key version");
    scopeKeys.push({ id: sk.id, parentWrap: await wrap(vaultKey, await unwrap(old, sk.parentWrap, ctx), kid(v), ctx) });
  }
  const envelopes = [];
  for (const m of input.members) {
    envelopes.push({ userId: m.userId, envelope: await sealVaultKeyFor(input.vaultId, v, vaultKey, m.publicKey) });
  }
  return {
    vaultKey,
    request: {
      newKeyVersion: v,
      metaCt: await wrap(vaultKey, json(input.meta), kid(v), { resourceType: "vault-meta", resourceId: input.vaultId, revision: v }),
      envelopes,
      items,
      folders,
      templates,
      attachments,
      versions,
      scopeKeys,
    },
  };
}

export interface RotateRequest {
  newKeyVersion: number;
  metaCt: string;
  envelopes: { userId: string; envelope: string }[];
  items: { id: string; baseRevision: number; wrappedDek: string }[];
  folders: { id: string; baseRevision: number; nameCt: string }[];
  templates: { id: string; baseRevision: number; definitionCt: string }[];
  attachments: { id: string; wrappedKey: string }[];
  versions: { id: string; wrappedDek: string }[];
  scopeKeys: { id: string; parentWrap: string }[];
}

// ---- Attachments: each file has its own random key, wrapped by the vault key; the server stores only ciphertext ----

export interface AttachmentMeta {
  name: string;
  type: string;
  size: number;
}
export interface EncryptedAttachment {
  keyVersion: number;
  wrappedKey: string;
  metaCt: string;
  /** nonce (12 bytes) followed by the AES-GCM ciphertext and tag. */
  content: Uint8Array;
}
const attKeyCtx = (id: string) => ({ resourceType: "attachment-key", resourceId: id });
const attCtx = (id: string, resourceType: string) => ({ resourceType, resourceId: id });

export async function encryptAttachment(vaultKey: Uint8Array, keyVersion: number, id: string, data: Uint8Array, meta: AttachmentMeta): Promise<EncryptedAttachment> {
  const fileKey = randomBytes(32);
  const sealed = await seal(fileKey, data, "fk", attCtx(id, "attachment"));
  const nonce = fromB64u(sealed.nonce);
  const ct = fromB64u(sealed.ct);
  const content = new Uint8Array(nonce.length + ct.length);
  content.set(nonce, 0);
  content.set(ct, nonce.length);
  return {
    keyVersion,
    wrappedKey: await wrap(vaultKey, fileKey, kid(keyVersion), attKeyCtx(id)),
    metaCt: await wrap(fileKey, json(meta), "fk", attCtx(id, "attachment-meta")),
    content,
  };
}

interface AttachmentRef {
  id: string;
  keyVersion: number;
  wrappedKey: string;
  metaCt: string;
}

export async function decryptAttachmentMeta(keys: Map<number, Uint8Array>, a: AttachmentRef): Promise<AttachmentMeta> {
  const vk = keys.get(a.keyVersion);
  if (!vk) throw new Error("missing vault key version");
  const fileKey = await unwrap(vk, a.wrappedKey, attKeyCtx(a.id));
  return parse<AttachmentMeta>(await unwrap(fileKey, a.metaCt, attCtx(a.id, "attachment-meta")));
}

export async function decryptAttachmentContent(keys: Map<number, Uint8Array>, a: AttachmentRef, content: Uint8Array): Promise<Uint8Array> {
  const vk = keys.get(a.keyVersion);
  if (!vk) throw new Error("missing vault key version");
  if (content.length < 12 + 16) throw new Error("decryption failed");
  const fileKey = await unwrap(vk, a.wrappedKey, attKeyCtx(a.id));
  const payload: Payload = { v: 1, alg: "A256GCM", kid: "fk", nonce: toB64u(content.slice(0, 12)), ct: toB64u(content.slice(12)) };
  return open(fileKey, payload, attCtx(a.id, "attachment"));
}
