import { createHash, randomBytes } from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import type { KeyMaterial } from "@pm/validation";
import { Prisma } from "@prisma/client";

export const unb64 = (s: string): Buffer => Buffer.from(s, "base64url");

/** What a browser shows as a key fingerprint: base64url(SHA-256(public key)). Compare with this, never a stored label. */
export const fingerprintOfKey = (publicKey: Uint8Array): string => createHash("sha256").update(publicKey).digest("base64url");

/**
 * Column values for a user's key material. The server keeps only slow hashes of the two
 * client-derived proof keys; everything else is an opaque blob it cannot open.
 */
export async function keyColumns(body: KeyMaterial) {
  // A label that does not match the key would let a swapped key hide behind a familiar fingerprint.
  if (fingerprintOfKey(unb64(body.publicKey)) !== body.publicKeyFingerprint) {
    throw new BadRequestException({ code: "VALIDATION_FAILED", message: "publicKeyFingerprint does not match publicKey" });
  }
  return {
    kdfSalt: unb64(body.kdfSalt),
    kdfParams: body.kdfParams,
    ...vaultKdfColumns(body),
    authHash: await hash(body.authKey),
    wrappedAccountKey: unb64(body.wrappedAccountKey),
    recoveryEnvelope: unb64(body.recoveryEnvelope),
    recoveryAuthHash: await hash(body.recoveryAuthKey),
    publicKey: unb64(body.publicKey),
    publicKeyFingerprint: body.publicKeyFingerprint,
    wrappedPrivateKey: unb64(body.wrappedPrivateKey),
  };
}

/** The separate vault passphrase's salt and cost: both or neither (neither means the account password unlocks). */
export function vaultKdfColumns(body: { vaultKdfSalt?: string; vaultKdfParams?: unknown }) {
  if (!!body.vaultKdfSalt !== !!body.vaultKdfParams) throw new BadRequestException({ code: "VALIDATION_FAILED", message: "vaultKdfSalt and vaultKdfParams go together" });
  return body.vaultKdfSalt ? { vaultKdfSalt: unb64(body.vaultKdfSalt), vaultKdfParams: body.vaultKdfParams as object } : { vaultKdfSalt: null, vaultKdfParams: Prisma.DbNull };
}

/** One-time invitation / activation token. Only its SHA-256 is stored. */
export function newToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashToken(token) };
}

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export const INVITE_TTL_MS = 72 * 60 * 60 * 1000;
