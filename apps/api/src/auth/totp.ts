import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

/** RFC 6238 TOTP (HMAC-SHA1, 30 s step, 6 digits), which every authenticator app supports. */

const STEP_SECONDS = 30;
const DIGITS = 6;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export const newTotpSecret = (): Buffer => randomBytes(20);

export function hotp(secret: Uint8Array, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", secret).update(msg).digest();
  const o = h[h.length - 1]! & 0x0f;
  const bin = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(bin % 10 ** DIGITS).padStart(DIGITS, "0");
}

export const stepAt = (ms = Date.now()): number => Math.floor(ms / 1000 / STEP_SECONDS);

/**
 * Returns the matching step (so the caller can refuse to accept the same step twice) or null.
 * Accepts one step of clock drift either way.
 */
export function verifyTotp(secret: Uint8Array, code: string, lastUsedStep: number | null, nowMs = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = stepAt(nowMs);
  for (const step of [now, now - 1, now + 1]) {
    if (lastUsedStep !== null && step <= lastUsedStep) continue;
    const expected = Buffer.from(hotp(secret, step));
    const given = Buffer.from(code);
    if (expected.length === given.length && timingSafeEqual(expected, given)) return step;
  }
  return null;
}

export function otpauthUri(issuer: string, account: string, secret: Uint8Array): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${base32(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}

// ---- secret at rest: AES-256-GCM under a key derived from the server secret ----

const key = (serverSecret: string): Buffer =>
  Buffer.from(hkdfSync("sha256", Buffer.from(serverSecret), Buffer.alloc(0), "pm/mfa-secret/v1", 32));

export function sealSecret(serverSecret: string, userId: string, secret: Uint8Array): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(serverSecret), iv);
  c.setAAD(Buffer.from(userId));
  const ct = Buffer.concat([c.update(secret), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function openSecret(serverSecret: string, userId: string, blob: Uint8Array): Buffer {
  const b = Buffer.from(blob);
  const d = createDecipheriv("aes-256-gcm", key(serverSecret), b.subarray(0, 12));
  d.setAAD(Buffer.from(userId));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}

// ---- backup codes ----

export const hashBackupCode = (code: string): string => createHash("sha256").update(code.replace(/-/g, "").toLowerCase()).digest("hex");

/** Ten one-time codes like "a1b2c-d3e4f". Only their hashes are stored. */
export function newBackupCodes(): { codes: string[]; hashes: string[] } {
  const codes = Array.from({ length: 10 }, () => {
    const h = randomBytes(5).toString("hex");
    return `${h.slice(0, 5)}-${h.slice(5)}`;
  });
  return { codes, hashes: codes.map(hashBackupCode) };
}
