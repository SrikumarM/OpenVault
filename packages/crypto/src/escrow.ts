import { wrap } from "./aead";
import { fingerprint, generateKeyPair, openSealed, sealToPublicKey } from "./asymmetric";
import { fromB64u, randomBytes, toB64u } from "./encoding";
import { deriveRecoveryAuthKey } from "./kdf";

/**
 * Optional organization recovery escrow. This deliberately weakens zero-knowledge for members who opt in:
 * whoever holds the Escrow Key can open an enrolled member's Account Key. See docs/BACKUP-RECOVERY.md.
 */
const ctxEscrow = (orgId: string) => ({ resourceType: "account-key-escrow", resourceId: orgId }) as const;
const CTX_AK_RECOVERY = { resourceType: "account-key-recovery", resourceId: "v1" } as const;

export interface EscrowKey {
  /** Registered with the server. */
  publicKey: string;
  fingerprint: string;
  /** Shown once to the administrator who enables escrow and kept offline. Never sent to the server. */
  escrowKey: string;
}

export async function createEscrowKey(): Promise<EscrowKey> {
  const pair = await generateKeyPair();
  return {
    publicKey: toB64u(pair.publicKey),
    fingerprint: await fingerprint(pair.publicKey),
    escrowKey: `${toB64u(pair.privateKey)}.${toB64u(pair.publicKey)}`,
  };
}

/** Run in the member's browser while unlocked, after they agreed to enrol. */
export const sealAccountKeyToEscrow = (escrowPublicKey: string, accountKey: Uint8Array, orgId: string): Promise<string> =>
  sealToPublicKey(fromB64u(escrowPublicKey), accountKey, ctxEscrow(orgId));

/** Run in an administrator's browser with the offline Escrow Key. */
export async function openEscrowedAccountKey(escrowKey: string, envelope: string, orgId: string): Promise<Uint8Array> {
  const [priv, pub] = escrowKey.trim().split(".");
  if (!priv || !pub) throw new Error("invalid escrow key");
  return openSealed(fromB64u(priv), fromB64u(pub), envelope, ctxEscrow(orgId));
}

export interface IssuedRecoveryKey {
  /** Handed to the member out of band; they use it on the normal recovery page. */
  recoveryKey: string;
  recoveryEnvelope: string;
  recoveryAuthKey: string;
}

/**
 * Wraps an Account Key under a fresh Recovery Key. Escrow recovery uses this so that the member sets their own
 * new master password through the normal recovery flow; the administrator never chooses or learns it.
 */
export async function issueRecoveryKey(accountKey: Uint8Array): Promise<IssuedRecoveryKey> {
  const rk = randomBytes(32);
  return {
    recoveryKey: toB64u(rk),
    recoveryEnvelope: await wrap(rk, accountKey, "recovery", CTX_AK_RECOVERY),
    recoveryAuthKey: toB64u(await deriveRecoveryAuthKey(rk)),
  };
}
