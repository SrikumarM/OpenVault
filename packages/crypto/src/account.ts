import { unwrap, wrap } from "./aead";
import { fingerprint, generateKeyPair } from "./asymmetric";
import { bytesEqual } from "./encoding";
import { publicKeyFromPrivate } from "./pins";
import { fromB64u, randomBytes, toB64u, utf8 } from "./encoding";
import { DEFAULT_KDF, deriveAccountSecrets, deriveMasterKey, deriveRecoveryAuthKey, hkdf, type KdfParams } from "./kdf";

const CTX_AK = { resourceType: "account-key", resourceId: "v1" } as const;
const CTX_AK_RECOVERY = { resourceType: "account-key-recovery", resourceId: "v1" } as const;
const CTX_PRIV = { resourceType: "user-private-key", resourceId: "v1" } as const;
const CTX_ORG_NAME = { resourceType: "org-name", resourceId: "v1" } as const;

/** Keys that exist only in the client's memory after unlock. */
export interface UnlockedAccount {
  accountKey: Uint8Array;
  privateKey: Uint8Array;
  publicKey: Uint8Array;
  /** The server handed back a different public key than this private key's own (a substituted key; shown to the user). */
  serverKeyDiffers?: boolean;
}

/** Your own key pair after unlock: the public half is worked out from the private one, never taken from the server. */
async function ownKeys(accountKey: Uint8Array, privateKey: Uint8Array, served: string): Promise<UnlockedAccount> {
  const publicKey = await publicKeyFromPrivate(privateKey);
  return { accountKey, privateKey, publicKey, ...(bytesEqual(publicKey, fromB64u(served)) ? {} : { serverKeyDiffers: true }) };
}

/** What the server stores for a user (all opaque to it). Matches @pm/validation keyMaterialSchema. */
export interface KeyMaterial {
  /** Salt and cost for the account password (sign-in). */
  kdfSalt: string;
  kdfParams: KdfParams;
  /** Salt and cost for the vault passphrase. Absent: the account password also unlocks the vault. */
  vaultKdfSalt?: string;
  vaultKdfParams?: KdfParams;
  authKey: string;
  wrappedAccountKey: string;
  recoveryEnvelope: string;
  recoveryAuthKey: string;
  publicKey: string;
  publicKeyFingerprint: string;
  wrappedPrivateKey: string;
}

export interface CreatedAccount {
  material: KeyMaterial;
  /** Shown to the user once; never sent anywhere. */
  recoveryKey: string;
  unlocked: UnlockedAccount;
}

/**
 * New account keys. `password` signs in (only a derived auth key reaches the server). With a `passphrase`, the vault
 * is unlocked by that separate secret instead (own salt, its own Argon2id run); without one, by the same password.
 */
export async function createAccount(password: string, kdfParams: KdfParams = DEFAULT_KDF, passphrase?: string): Promise<CreatedAccount> {
  const salt = randomBytes(16);
  const login = await deriveAccountSecrets(await deriveMasterKey(password, salt, kdfParams));
  const authKey = login.authKey;
  const vaultSalt = passphrase ? randomBytes(16) : null;
  const kek = vaultSalt ? (await deriveAccountSecrets(await deriveMasterKey(passphrase!, vaultSalt, kdfParams))).kek : login.kek;

  const accountKey = randomBytes(32);
  const recoveryKeyBytes = randomBytes(32);
  const pair = await generateKeyPair();

  const material: KeyMaterial = {
    kdfSalt: toB64u(salt),
    kdfParams,
    ...(vaultSalt ? { vaultKdfSalt: toB64u(vaultSalt), vaultKdfParams: kdfParams } : {}),
    authKey: toB64u(authKey),
    wrappedAccountKey: await wrap(kek, accountKey, "kek", CTX_AK),
    recoveryEnvelope: await wrap(recoveryKeyBytes, accountKey, "recovery", CTX_AK_RECOVERY),
    recoveryAuthKey: toB64u(await deriveRecoveryAuthKey(recoveryKeyBytes)),
    publicKey: toB64u(pair.publicKey),
    publicKeyFingerprint: await fingerprint(pair.publicKey),
    wrappedPrivateKey: await wrap(accountKey, pair.privateKey, "ak", CTX_PRIV),
  };
  return {
    material,
    recoveryKey: toB64u(recoveryKeyBytes),
    unlocked: { accountKey, privateKey: pair.privateKey, publicKey: pair.publicKey },
  };
}

export interface LoginKeys {
  kdfSalt: string;
  kdfParams: KdfParams;
  vaultKdfSalt?: string | null;
  vaultKdfParams?: KdfParams | null;
  wrappedAccountKey: string;
  wrappedPrivateKey: string;
  publicKey: string;
}

/** Derives the auth key to send to the server at login. */
export async function deriveLoginAuthKey(password: string, kdfSalt: string, kdfParams: KdfParams): Promise<string> {
  const { authKey } = await deriveAccountSecrets(await deriveMasterKey(password, fromB64u(kdfSalt), kdfParams));
  return toB64u(authKey);
}

/** Does this account unlock with a vault passphrase of its own (rather than the account password)? */
export const hasVaultPassphrase = (keys: Pick<LoginKeys, "vaultKdfSalt">): boolean => !!keys.vaultKdfSalt;

/**
 * Unlocks with the vault passphrase, or with the account password for accounts that have no separate passphrase.
 * A wrong secret fails with "decryption failed"; the server is never asked.
 */
export async function unlockAccount(secret: string, keys: LoginKeys): Promise<UnlockedAccount> {
  const salt = keys.vaultKdfSalt ?? keys.kdfSalt;
  const params = (keys.vaultKdfSalt ? keys.vaultKdfParams : null) ?? keys.kdfParams;
  const { kek } = await deriveAccountSecrets(await deriveMasterKey(secret, fromB64u(salt), params));
  const accountKey = await unwrap(kek, keys.wrappedAccountKey, CTX_AK);
  const privateKey = await unwrap(accountKey, keys.wrappedPrivateKey, CTX_PRIV);
  return ownKeys(accountKey, privateKey, keys.publicKey);
}

/** Sent to the server to authorize a recovery; derived one-way from the Recovery Key. */
export async function recoveryAuthKeyFor(recoveryKey: string): Promise<string> {
  return toB64u(await deriveRecoveryAuthKey(fromB64u(recoveryKey)));
}

/** Recovers the Account Key from the one-time Recovery Key. */
export async function recoverAccountKey(recoveryKey: string, recoveryEnvelope: string): Promise<Uint8Array> {
  return unwrap(fromB64u(recoveryKey), recoveryEnvelope, CTX_AK_RECOVERY);
}

/** New master password: fresh salt and auth key, same Account Key, so vault data is untouched. */
export async function rewrapForNewPassword(
  accountKey: Uint8Array,
  newPassword: string,
  kdfParams: KdfParams = DEFAULT_KDF,
): Promise<Pick<KeyMaterial, "kdfSalt" | "kdfParams" | "authKey" | "wrappedAccountKey">> {
  const salt = randomBytes(16);
  const { authKey, kek } = await deriveAccountSecrets(await deriveMasterKey(newPassword, salt, kdfParams));
  return {
    kdfSalt: toB64u(salt),
    kdfParams,
    authKey: toB64u(authKey),
    wrappedAccountKey: await wrap(kek, accountKey, "kek", CTX_AK),
  };
}

/** A new vault passphrase: the same Account Key under a key from the passphrase. The account password is unaffected. */
export async function rewrapForNewPassphrase(
  accountKey: Uint8Array,
  passphrase: string,
  kdfParams: KdfParams = DEFAULT_KDF,
): Promise<{ vaultKdfSalt: string; vaultKdfParams: KdfParams; wrappedAccountKey: string }> {
  const salt = randomBytes(16);
  const { kek } = await deriveAccountSecrets(await deriveMasterKey(passphrase, salt, kdfParams));
  return { vaultKdfSalt: toB64u(salt), vaultKdfParams: kdfParams, wrappedAccountKey: await wrap(kek, accountKey, "kek", CTX_AK) };
}

/** A new account password: only the sign-in proof changes; nothing encrypted depends on it once a passphrase exists. */
export async function newAccountPassword(password: string, kdfParams: KdfParams = DEFAULT_KDF): Promise<{ kdfSalt: string; kdfParams: KdfParams; authKey: string }> {
  const salt = randomBytes(16);
  const { authKey } = await deriveAccountSecrets(await deriveMasterKey(password, salt, kdfParams));
  return { kdfSalt: toB64u(salt), kdfParams, authKey: toB64u(authKey) };
}

/** Org name is encrypted with the Account Key until organization keys exist (Phase 6). */
export const sealOrgName = (accountKey: Uint8Array, name: string): Promise<string> =>
  wrap(accountKey, utf8(name), "ak", CTX_ORG_NAME);

// ---- Passkey sign-in (WebAuthn PRF) ----
//
// A passkey signature carries no key material, so on its own it cannot unlock a vault. Authenticators that support
// the WebAuthn PRF extension can also derive a stable 32-byte secret that only that authenticator (after user
// verification) can produce. We wrap the Account Key under a key derived from it and store the envelope on the
// server, exactly like the password-wrapped copy: the server holds ciphertext it cannot open.
const ctxPasskey = (credentialId: string) => ({ resourceType: "account-key-passkey", resourceId: credentialId }) as const;
const INFO_PASSKEY = "pm/passkey-prf/v1";

async function passkeyWrappingKey(prfOutput: Uint8Array): Promise<Uint8Array> {
  if (prfOutput.length !== 32) throw new Error("unexpected PRF output");
  return hkdf(prfOutput, INFO_PASSKEY, 32);
}

/** Random PRF input stored (not secret) next to the credential so any device can ask the authenticator for the same output. */
export const newPasskeySalt = (): string => toB64u(randomBytes(32));

/**
 * The one PRF input for passkeys that sign in. Sign-in asks before anyone is known (no email, empty allowCredentials),
 * so the input cannot be per credential; a fixed one is safe because the PRF itself is keyed per credential.
 * base64url(SHA-256("pm/passkey-signin/v2")); the API repeats this literal in passkeys.ts.
 */
export const PASSKEY_SIGNIN_SALT = "NeYbIMYqOd_lWK7JpUQsJCDX7PKIl8S81iEjU0a-Bjo";

export async function wrapAccountKeyForPasskey(prfOutput: Uint8Array, accountKey: Uint8Array, credentialId: string): Promise<string> {
  return wrap(await passkeyWrappingKey(prfOutput), accountKey, "prf", ctxPasskey(credentialId));
}

export async function unwrapAccountKeyFromPasskey(prfOutput: Uint8Array, envelope: string, credentialId: string): Promise<Uint8Array> {
  return unwrap(await passkeyWrappingKey(prfOutput), envelope, ctxPasskey(credentialId));
}

/** Finishes an unlock when the Account Key was obtained without the master password (passkey sign-in). */
export async function unlockWithAccountKey(accountKey: Uint8Array, keys: Pick<LoginKeys, "wrappedPrivateKey" | "publicKey">): Promise<UnlockedAccount> {
  const privateKey = await unwrap(accountKey, keys.wrappedPrivateKey, CTX_PRIV);
  return ownKeys(accountKey, privateKey, keys.publicKey);
}
