import { bs, fromB64u, fromUtf8, randomBytes, toB64u, utf8 } from "./encoding";

/** docs/CRYPTOGRAPHY.md §3. */
export interface Payload {
  v: 1;
  alg: "A256GCM";
  kid: string;
  nonce: string;
  ct: string;
}

/** Binds a ciphertext to where it belongs; moving it elsewhere makes decryption fail. */
export interface Context {
  resourceType: string;
  resourceId: string;
  fieldId?: string;
  revision?: number;
}

const NONCE_BYTES = 12;

function aad(kid: string, ctx: Context): Uint8Array {
  const parts = ["1", "A256GCM", kid, ctx.resourceType, ctx.resourceId, ctx.fieldId ?? "", String(ctx.revision ?? 0)];
  if (parts.some((p) => p.includes("|"))) throw new Error("context fields must not contain '|'");
  return utf8(parts.join("|"));
}

async function aesKey(raw: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error("AES-256 key must be 32 bytes");
  return crypto.subtle.importKey("raw", bs(raw), "AES-GCM", false, [usage]);
}

export async function seal(key: Uint8Array, plaintext: Uint8Array, kid: string, ctx: Context): Promise<Payload> {
  const nonce = randomBytes(NONCE_BYTES); // fresh random 96-bit nonce per encryption
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: bs(nonce), additionalData: bs(aad(kid, ctx)), tagLength: 128 },
    await aesKey(key, "encrypt"),
    bs(plaintext),
  );
  return { v: 1, alg: "A256GCM", kid, nonce: toB64u(nonce), ct: toB64u(new Uint8Array(ct)) };
}

/** Rejects unknown versions or algorithms instead of guessing. */
export async function open(key: Uint8Array, payload: Payload, ctx: Context): Promise<Uint8Array> {
  if (payload.v !== 1 || payload.alg !== "A256GCM") throw new Error("unsupported payload version");
  const nonce = fromB64u(payload.nonce);
  if (nonce.length !== NONCE_BYTES) throw new Error("bad nonce");
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bs(nonce), additionalData: bs(aad(payload.kid, ctx)), tagLength: 128 },
      await aesKey(key, "decrypt"),
      bs(fromB64u(payload.ct)),
    );
    return new Uint8Array(pt);
  } catch {
    throw new Error("decryption failed"); // deliberately uninformative
  }
}

export const encodePayload = (p: Payload): string => toB64u(utf8(JSON.stringify(p)));

export function decodePayload(s: string): Payload {
  let o: unknown;
  try {
    o = JSON.parse(fromUtf8(fromB64u(s)));
  } catch {
    throw new Error("malformed payload");
  }
  const p = o as Partial<Payload> | null;
  if (!p || p.v !== 1 || p.alg !== "A256GCM" || typeof p.kid !== "string" || typeof p.nonce !== "string" || typeof p.ct !== "string") {
    throw new Error("malformed payload");
  }
  return { v: 1, alg: "A256GCM", kid: p.kid, nonce: p.nonce, ct: p.ct };
}

/** Encrypt `plaintext` under `key` and return the transport string. */
export async function wrap(key: Uint8Array, plaintext: Uint8Array, kid: string, ctx: Context): Promise<string> {
  return encodePayload(await seal(key, plaintext, kid, ctx));
}

export async function unwrap(key: Uint8Array, encoded: string, ctx: Context): Promise<Uint8Array> {
  return open(key, decodePayload(encoded), ctx);
}
