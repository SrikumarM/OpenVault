import { bs, concat, fromB64u, toB64u } from "./encoding";
import { hkdf } from "./kdf";
import { open, seal, type Context, type Payload } from "./aead";

export interface KeyPair {
  /** Uncompressed P-256 point, 65 bytes. */
  publicKey: Uint8Array;
  /** PKCS#8 DER. Stored only wrapped by the Account Key. */
  privateKey: Uint8Array;
}

const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const INFO_ENVELOPE = "pm/envelope/v1";

export async function generateKeyPair(): Promise<KeyPair> {
  const kp = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
  return {
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)),
    privateKey: new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey)),
  };
}

/** Short stable identifier users compare out of band to detect public-key substitution. */
export async function fingerprint(publicKey: Uint8Array): Promise<string> {
  return toB64u(new Uint8Array(await crypto.subtle.digest("SHA-256", bs(publicKey))));
}

async function sharedSecret(privatePkcs8: Uint8Array, publicRaw: Uint8Array): Promise<Uint8Array> {
  const priv = await crypto.subtle.importKey("pkcs8", bs(privatePkcs8), ECDH, false, ["deriveBits"]);
  const pub = await crypto.subtle.importKey("raw", bs(publicRaw), ECDH, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256));
}

/**
 * Encrypts `plaintext` to a recipient's public key (ephemeral ECDH + HKDF + AES-GCM).
 * Output: ephemeralPublic(65) || nonce(12) || ciphertext||tag. Used for vault key envelopes.
 */
export async function sealToPublicKey(recipientPublic: Uint8Array, plaintext: Uint8Array, ctx: Context): Promise<string> {
  const eph = await generateKeyPair();
  const secret = await sharedSecret(eph.privateKey, recipientPublic);
  const key = await hkdf(secret, INFO_ENVELOPE, 32, concat(eph.publicKey, recipientPublic));
  const p = await seal(key, plaintext, "envelope", ctx);
  return toB64u(concat(eph.publicKey, fromB64u(p.nonce), fromB64u(p.ct)));
}

export async function openSealed(
  recipientPrivate: Uint8Array,
  recipientPublic: Uint8Array,
  encoded: string,
  ctx: Context,
): Promise<Uint8Array> {
  const data = fromB64u(encoded);
  if (data.length < 65 + 12 + 16) throw new Error("malformed envelope");
  const ephPublic = data.subarray(0, 65);
  const payload: Payload = {
    v: 1,
    alg: "A256GCM",
    kid: "envelope",
    nonce: toB64u(data.subarray(65, 77)),
    ct: toB64u(data.subarray(77)),
  };
  const secret = await sharedSecret(recipientPrivate, ephPublic);
  const key = await hkdf(secret, INFO_ENVELOPE, 32, concat(ephPublic, recipientPublic));
  return open(key, payload, ctx);
}

