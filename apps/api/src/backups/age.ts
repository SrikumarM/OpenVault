import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual, type KeyObject } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { once } from "node:events";

/**
 * The age file format (https://age-encryption.org/v1) with X25519 recipients, written with Node's own crypto so it
 * streams files of any size (ADR-019). Files open with the official `age` tool, so a backup stays readable without
 * this app: `age -d -i key.txt backup.dump.age > backup.dump`.
 */

const INTRO = "age-encryption.org/v1\n";
const X25519_INFO = "age-encryption.org/v1/X25519";
const CHUNK = 64 * 1024;
const TAG = 16;
const PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI = Buffer.from("302a300506032b656e032100", "hex");

// ---- Bech32 (BIP 173), the encoding of age keys ----

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk >>> 0;
}

const hrpExpand = (hrp: string): number[] => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

function convertBits(data: Iterable<number>, from: number, to: number, pad: boolean): number[] | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >>> bits) & max);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & max);
  } else if (bits >= from || ((acc << (to - bits)) & max)) {
    return null;
  }
  return out;
}

function bech32Encode(hrp: string, bytes: Uint8Array): string {
  const data = convertBits(bytes, 8, 5, true)!;
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...check].map((d) => CHARSET[d]).join("");
}

function bech32Decode(text: string): { hrp: string; bytes: Buffer } | null {
  if (text !== text.toLowerCase() && text !== text.toUpperCase()) return null;
  const s = text.toLowerCase();
  const sep = s.lastIndexOf("1");
  if (sep < 1 || sep + 7 > s.length) return null;
  const hrp = s.slice(0, sep);
  const data = [...s.slice(sep + 1)].map((c) => CHARSET.indexOf(c));
  if (data.some((d) => d < 0) || polymod([...hrpExpand(hrp), ...data]) !== 1) return null;
  const bytes = convertBits(data.slice(0, -6), 5, 8, false);
  return bytes ? { hrp, bytes: Buffer.from(bytes) } : null;
}

// ---- Keys ----

const privateKey = (raw: Uint8Array): KeyObject => createPrivateKey({ key: Buffer.concat([PKCS8, raw]), format: "der", type: "pkcs8" });
const publicKey = (raw: Uint8Array): KeyObject => createPublicKey({ key: Buffer.concat([SPKI, raw]), format: "der", type: "spki" });
const rawPublic = (key: KeyObject): Buffer => key.export({ format: "der", type: "spki" }).subarray(SPKI.length);
const x25519 = (priv: KeyObject, pubRaw: Uint8Array): Buffer => diffieHellman({ privateKey: priv, publicKey: publicKey(pubRaw) });

/** The 32-byte public key of an `age1…` recipient, or null when it is not one. */
export function parseRecipient(recipient: string): Buffer | null {
  const d = bech32Decode(recipient.trim());
  return d && d.hrp === "age" && d.bytes.length === 32 && recipient.trim() === recipient.trim().toLowerCase() ? d.bytes : null;
}

/** The 32-byte secret of an `AGE-SECRET-KEY-1…` identity, or null. Comment lines (as `age-keygen` writes) are skipped. */
export function parseIdentity(text: string): Buffer | null {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
  if (!line || line !== line.toUpperCase()) return null;
  const d = bech32Decode(line);
  return d && d.hrp === "age-secret-key-" && d.bytes.length === 32 ? d.bytes : null;
}

/** A short fingerprint shown next to a key and kept with each backup, so you know which private key opens a file. */
export const fingerprint = (recipient: Buffer): string => createHash("sha256").update(recipient).digest("hex").slice(0, 16).replace(/(.{4})(?!$)/g, "$1:");

export function identityToRecipient(secret: Uint8Array): string {
  return bech32Encode("age", rawPublic(createPublicKey(privateKey(secret))));
}

/** A new key pair, for tests and the command line; the web app makes its own in the browser. */
export function generateIdentity(): { identity: string; recipient: string } {
  const secret = randomBytes(32);
  return { identity: bech32Encode("age-secret-key-", secret).toUpperCase(), recipient: identityToRecipient(secret) };
}

// ---- Header ----

const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64").replace(/=+$/, "");
const unb64 = (s: string): Buffer => {
  if (!/^[A-Za-z0-9+/]*$/.test(s)) throw new Error("bad base64");
  return Buffer.from(s, "base64");
};
const hkdf = (ikm: Uint8Array, salt: Uint8Array, info: string): Buffer => Buffer.from(hkdfSync("sha256", ikm, salt, info, 32));

function aead(key: Uint8Array, nonce: Uint8Array, data: Uint8Array): Buffer {
  const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG });
  return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
}

function unaead(key: Uint8Array, nonce: Uint8Array, data: Uint8Array): Buffer {
  const d = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG });
  d.setAuthTag(data.subarray(data.length - TAG));
  return Buffer.concat([d.update(data.subarray(0, data.length - TAG)), d.final()]);
}

/** Body lines are 64 columns; the last is always shorter (an empty line when the body fills the previous one). */
function wrapBody(body: Buffer): string {
  const s = b64(body);
  const lines: string[] = [];
  for (let i = 0; i <= s.length; i += 64) lines.push(s.slice(i, i + 64));
  return lines.join("\n");
}

function header(fileKey: Buffer, recipients: Buffer[]): Buffer {
  let text = INTRO;
  for (const r of recipients) {
    const { privateKey: eph, publicKey: ephPub } = generateKeyPairSync("x25519");
    const share = rawPublic(ephPub);
    const wrapKey = hkdf(x25519(eph, r), Buffer.concat([share, r]), X25519_INFO);
    text += `-> X25519 ${b64(share)}\n${wrapBody(aead(wrapKey, Buffer.alloc(12), fileKey))}\n`;
  }
  text += "---";
  const mac = createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header")).update(text).digest();
  return Buffer.from(`${text} ${b64(mac)}\n`);
}

const streamNonce = (counter: bigint, last: boolean): Buffer => {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(counter, 3);
  n[11] = last ? 1 : 0;
  return n;
};

/** Reads a file as exact-size blocks, telling which one is last (age marks the final chunk). */
async function* blocks(path: string, size: number, start = 0): AsyncGenerator<{ data: Buffer; last: boolean }> {
  let buf = Buffer.alloc(0);
  let pending: Buffer | null = null;
  for await (const piece of createReadStream(path, { start, highWaterMark: size })) {
    buf = Buffer.concat([buf, piece as Buffer]);
    while (buf.length >= size) {
      if (pending) yield { data: pending, last: false };
      pending = buf.subarray(0, size);
      buf = buf.subarray(size);
    }
  }
  if (buf.length > 0) {
    if (pending) yield { data: pending, last: false };
    yield { data: buf, last: true };
  } else {
    yield { data: pending ?? Buffer.alloc(0), last: true };
  }
}

type Out = ReturnType<typeof createWriteStream>;

/** One 'error' listener for the stream's whole life: an error between writes is kept on `out.errored`, never unhandled. */
function output(path: string): Out {
  return createWriteStream(path, { mode: 0o600 }).on("error", () => undefined);
}

async function write(out: Out, data: Buffer): Promise<void> {
  if (out.errored) throw out.errored;
  if (!out.write(data)) await once(out, "drain");
}

/** A stream that failed never emits 'finish': waiting for it would hang the backup or restore for good. */
async function finish(out: Out): Promise<void> {
  if (out.errored) throw out.errored;
  out.end();
  await once(out, "finish");
}

/** Encrypts `src` to `dst` for every recipient (`age1…`); any one of their private keys opens it. */
export async function encryptFile(src: string, dst: string, recipients: string[]): Promise<void> {
  const keys = recipients.map((r) => {
    const k = parseRecipient(r);
    if (!k) throw new Error("not an age public key");
    return k;
  });
  if (keys.length === 0) throw new Error("no recipients");
  const fileKey = randomBytes(16);
  const nonce = randomBytes(16);
  const payloadKey = hkdf(fileKey, nonce, "payload");
  const out = output(dst);
  try {
    await write(out, header(fileKey, keys));
    await write(out, nonce);
    let counter = 0n;
    for await (const { data, last } of blocks(src, CHUNK)) await write(out, aead(payloadKey, streamNonce(counter++, last), data));
  } finally {
    await finish(out);
  }
}

/** Reads the text header (up to and including the MAC line) and returns it with the byte offset where the payload starts. */
async function readHeader(path: string): Promise<{ text: string; end: number }> {
  let buf = Buffer.alloc(0);
  for await (const piece of createReadStream(path, { highWaterMark: 4096, end: 64 * 1024 })) {
    buf = Buffer.concat([buf, piece as Buffer]);
    const at = buf.indexOf("\n--- ");
    if (at >= 0) {
      const nl = buf.indexOf("\n", at + 5);
      if (nl >= 0) return { text: buf.subarray(0, nl + 1).toString("latin1"), end: nl + 1 };
    }
  }
  throw new Error("This is not an age-encrypted file");
}

/** Decrypts `src` to `dst` with an `AGE-SECRET-KEY-1…` identity. Throws when the key does not match or the file was changed. */
export async function decryptFile(src: string, dst: string, identity: string): Promise<void> {
  const secret = parseIdentity(identity);
  if (!secret) throw new Error("That is not an age private key (AGE-SECRET-KEY-1…)");
  const { text, end } = await readHeader(src);
  if (!text.startsWith(INTRO)) throw new Error("This is not an age-encrypted file");
  const priv = privateKey(secret);
  const ours = rawPublic(createPublicKey(priv));
  const lines = text.slice(INTRO.length, -1).split("\n");
  const macLine = lines.pop()!;
  let fileKey: Buffer | null = null;
  for (let i = 0; i < lines.length; i++) {
    const args = lines[i]!.split(" ");
    if (args[0] !== "->") throw new Error("This age file is damaged");
    let body = "";
    while (i + 1 < lines.length && !lines[i + 1]!.startsWith("-> ")) {
      body += lines[++i];
      if (lines[i]!.length < 64) break;
    }
    if (args[1] !== "X25519" || args.length !== 3 || fileKey) continue;
    const share = unb64(args[2]!);
    if (share.length !== 32) continue;
    try {
      fileKey = unaead(hkdf(x25519(priv, share), Buffer.concat([share, ours]), X25519_INFO), Buffer.alloc(12), unb64(body));
    } catch {
      // another recipient's stanza
    }
  }
  if (!fileKey) throw new Error("This private key cannot open the file: it was encrypted to other keys");
  const macText = text.slice(0, text.length - macLine.length - 1 + 3);
  const expected = createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header")).update(macText).digest();
  const given = unb64(macLine.slice(4));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error("This age file is damaged or was changed");

  const nonce = await readExact(src, end, 16);
  if (nonce.length !== 16) throw new Error("This age file is cut short");
  const payloadKey = hkdf(fileKey, nonce, "payload");
  const out = output(dst);
  try {
    let counter = 0n;
    for await (const { data, last } of blocks(src, CHUNK + TAG, end + 16)) {
      if (data.length < TAG) throw new Error("This age file is cut short");
      await write(out, unaead(payloadKey, streamNonce(counter++, last), data));
    }
  } finally {
    await finish(out);
  }
}

async function readExact(path: string, start: number, length: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const piece of createReadStream(path, { start, end: start + length - 1 })) parts.push(piece as Buffer);
  return Buffer.concat(parts);
}
