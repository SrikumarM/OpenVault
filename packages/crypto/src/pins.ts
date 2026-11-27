import { unwrap, wrap } from "./aead";
import { bs, concat, fromB64u, fromUtf8, utf8 } from "./encoding";

/**
 * Key fingerprints this person has checked with a colleague, by user id. Kept encrypted under the Account Key, so the
 * server can drop pins (that only means asking again) but cannot add or change one.
 */
export type KeyPins = Record<string, string>;

const CTX_PINS = { resourceType: "key-pins", resourceId: "v1" } as const;

/** Your own public key, worked out from your private key (never trust the copy the server hands back). */
export async function publicKeyFromPrivate(privatePkcs8: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("pkcs8", bs(privatePkcs8), { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const jwk = await crypto.subtle.exportKey("jwk", k);
  if (!jwk.x || !jwk.y) throw new Error("not a P-256 private key");
  return concat(new Uint8Array([4]), fromB64u(jwk.x), fromB64u(jwk.y));
}

export const sealKeyPins = (accountKey: Uint8Array, pins: KeyPins): Promise<string> => wrap(accountKey, utf8(JSON.stringify(pins)), "ak", CTX_PINS);

/** Throws on a blob that does not open or is not a map of strings; the caller treats that as no pins at all. */
export async function openKeyPins(accountKey: Uint8Array, encoded: string): Promise<KeyPins> {
  const o = JSON.parse(fromUtf8(await unwrap(accountKey, encoded, CTX_PINS))) as unknown;
  if (!o || typeof o !== "object" || Array.isArray(o) || Object.values(o).some((v) => typeof v !== "string")) throw new Error("malformed key pins");
  return o as KeyPins;
}
