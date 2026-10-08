import { unwrap, wrap } from "./aead";
import { fromB64u, fromUtf8, randomBytes, toB64u, utf8 } from "./encoding";
import { DEFAULT_KDF, deriveMasterKey, type KdfParams } from "./kdf";

/**
 * Password-protected export file. Independent of the account: the file is opened with the export
 * password alone, using Argon2id and AES-256-GCM, so it can be restored on any instance.
 */
export interface EncryptedExport {
  format: "pm-export";
  version: 1;
  kdfSalt: string;
  kdfParams: KdfParams;
  ct: string;
}

const CTX = { resourceType: "export", resourceId: "v1" } as const;

export async function encryptExport(password: string, data: unknown, kdfParams: KdfParams = DEFAULT_KDF): Promise<EncryptedExport> {
  const salt = randomBytes(16);
  const key = await deriveMasterKey(password, salt, kdfParams);
  return { format: "pm-export", version: 1, kdfSalt: toB64u(salt), kdfParams, ct: await wrap(key, utf8(JSON.stringify(data)), "export", CTX) };
}

/** Throws "decryption failed" on a wrong password or a modified file. */
export async function decryptExport<T>(password: string, file: EncryptedExport): Promise<T> {
  if (file?.format !== "pm-export" || file.version !== 1) throw new Error("not a pm-export file");
  const key = await deriveMasterKey(password, fromB64u(file.kdfSalt), file.kdfParams);
  return JSON.parse(fromUtf8(await unwrap(key, file.ct, CTX))) as T;
}
