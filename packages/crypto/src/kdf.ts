import { argon2id } from "hash-wasm";
import { bs, utf8 } from "./encoding";

export interface KdfParams {
  alg: "argon2id";
  /** memory in KiB */
  m: number;
  t: number;
  p: number;
}

/** docs/CRYPTOGRAPHY.md §1. The server enforces the same floors. */
export const DEFAULT_KDF: KdfParams = { alg: "argon2id", m: 65536, t: 3, p: 1 };

/** Master Key = Argon2id(NFKC(password), salt). 256-bit. Never leaves the client. */
export async function deriveMasterKey(password: string, salt: Uint8Array, params: KdfParams): Promise<Uint8Array> {
  if (params.alg !== "argon2id") throw new Error("unsupported KDF");
  if (salt.length < 16) throw new Error("salt too short");
  return argon2id({
    password: password.normalize("NFKC"),
    salt,
    parallelism: params.p,
    iterations: params.t,
    memorySize: params.m,
    hashLength: 32,
    outputType: "binary",
  });
}

/** HKDF-SHA-256 (RFC 5869). `info` separates key purposes. */
export async function hkdf(ikm: Uint8Array, info: string | Uint8Array, length = 32, salt: Uint8Array = new Uint8Array(0)): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", bs(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: bs(salt), info: bs(typeof info === "string" ? utf8(info) : info) },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export const INFO_AUTH = "pm/auth/v1";
export const INFO_KEK = "pm/kek/v1";
export const INFO_RECOVERY_AUTH = "pm/recovery-auth/v1";

/** Splits the Master Key into independent keys: one sent to the server, one that never leaves the client. */
export async function deriveAccountSecrets(masterKey: Uint8Array): Promise<{ authKey: Uint8Array; kek: Uint8Array }> {
  const [authKey, kek] = await Promise.all([hkdf(masterKey, INFO_AUTH), hkdf(masterKey, INFO_KEK)]);
  return { authKey, kek };
}

/** Proves possession of the Recovery Key to the server without revealing it (one-way derivation). */
export async function deriveRecoveryAuthKey(recoveryKey: Uint8Array): Promise<Uint8Array> {
  return hkdf(recoveryKey, INFO_RECOVERY_AUTH);
}
