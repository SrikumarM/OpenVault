import { createHash, randomBytes } from "node:crypto";
import { hash } from "@node-rs/argon2";
import type { KeyMaterial } from "@pm/validation";

export const unb64 = (s: string): Buffer => Buffer.from(s, "base64url");

/**
 * Column values for a user's key material. The server keeps only slow hashes of the two
 * client-derived proof keys; everything else is an opaque blob it cannot open.
 */
export async function keyColumns(body: KeyMaterial) {
  return {
    kdfSalt: unb64(body.kdfSalt),
    kdfParams: body.kdfParams,
    authHash: await hash(body.authKey),
    wrappedAccountKey: unb64(body.wrappedAccountKey),
    recoveryEnvelope: unb64(body.recoveryEnvelope),
    recoveryAuthHash: await hash(body.recoveryAuthKey),
    publicKey: unb64(body.publicKey),
    publicKeyFingerprint: body.publicKeyFingerprint,
    wrappedPrivateKey: unb64(body.wrappedPrivateKey),
  };
}

/** One-time invitation / activation token. Only its SHA-256 is stored. */
export function newToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashToken(token) };
}

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export const INVITE_TTL_MS = 72 * 60 * 60 * 1000;
