import { hash } from "@node-rs/argon2";
import { describe, expect, it } from "vitest";
import {
  createAccount,
  hasVaultPassphrase,
  newAccountPassword,
  rewrapForNewPassphrase,
  unlockAccount,
  decodePayload,
  deriveAccountSecrets,
  deriveLoginAuthKey,
  deriveMasterKey,
  encodePayload,
  fingerprint,
  fromB64u,
  generateKeyPair,
  hkdf,
  open,
  openSealed,
  randomBytes,
  recoverAccountKey,
  rewrapForNewPassword,
  seal,
  sealToPublicKey,
  toB64u,
  unlockAccount,
  unwrap,
  utf8,
  wrap,
  type KdfParams,
} from "./index";

const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
// Low-cost parameters keep unit tests fast; production floors are enforced by the server schema.
const FAST: KdfParams = { alg: "argon2id", m: 256, t: 1, p: 1 };
const ctx = { resourceType: "item", resourceId: "item-1", fieldId: "password", revision: 3 };

describe("HKDF-SHA-256", () => {
  it("matches RFC 5869 test case 1", async () => {
    const okm = await hkdf(hex("0b".repeat(22)), hex("f0f1f2f3f4f5f6f7f8f9"), 42, hex("000102030405060708090a0b0c"));
    expect(toHex(okm)).toBe(
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    );
  });
  it("separates purposes: auth key and KEK differ", async () => {
    const { authKey, kek } = await deriveAccountSecrets(randomBytes(32));
    expect(toHex(authKey)).not.toBe(toHex(kek));
  });
});

describe("Argon2id", () => {
  it("agrees with an independent implementation (@node-rs/argon2)", async () => {
    const salt = hex("000102030405060708090a0b0c0d0e0f");
    const mine = await deriveMasterKey("correct horse", salt, { alg: "argon2id", m: 1024, t: 2, p: 1 });
    const encoded = await hash("correct horse", {
      algorithm: 2, // Argon2id
      memoryCost: 1024,
      timeCost: 2,
      parallelism: 1,
      outputLen: 32,
      salt: Buffer.from(salt),
    });
    const theirs = encoded.split("$").pop()!;
    expect(toB64u(mine)).toBe(theirs.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"));
  });
  it("normalizes the password (NFKC) so equivalent Unicode unlocks the same", async () => {
    const salt = randomBytes(16);
    const a = await deriveMasterKey("é", salt, FAST);
    const b = await deriveMasterKey("é", salt, FAST);
    expect(toHex(a)).toBe(toHex(b));
  });
  it("rejects short salts", async () => {
    await expect(deriveMasterKey("x", randomBytes(8), FAST)).rejects.toThrow();
  });
});

describe("AES-256-GCM payloads", () => {
  it("round-trips", async () => {
    const key = randomBytes(32);
    const p = await seal(key, utf8("hunter2"), "k1", ctx);
    expect(new TextDecoder().decode(await open(key, p, ctx))).toBe("hunter2");
    expect(p).toMatchObject({ v: 1, alg: "A256GCM", kid: "k1" });
  });

  it("uses a unique nonce every time", async () => {
    const key = randomBytes(32);
    const nonces = new Set<string>();
    for (let i = 0; i < 2000; i++) nonces.add((await seal(key, utf8("x"), "k", ctx)).nonce);
    expect(nonces.size).toBe(2000);
  });

  it("fails on any tampering", async () => {
    const key = randomBytes(32);
    const p = await seal(key, utf8("secret"), "k1", ctx);
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    await expect(open(key, { ...p, ct: flip(p.ct) }, ctx)).rejects.toThrow("decryption failed");
    await expect(open(key, { ...p, nonce: flip(p.nonce) }, ctx)).rejects.toThrow("decryption failed");
    await expect(open(key, { ...p, kid: "k2" }, ctx)).rejects.toThrow("decryption failed");
    await expect(open(randomBytes(32), p, ctx)).rejects.toThrow("decryption failed");
  });

  it("is bound to its context (item, field, revision)", async () => {
    const key = randomBytes(32);
    const p = await seal(key, utf8("secret"), "k1", ctx);
    for (const bad of [
      { ...ctx, resourceId: "item-2" },
      { ...ctx, fieldId: "username" },
      { ...ctx, revision: 4 },
      { ...ctx, resourceType: "folder" },
    ]) {
      await expect(open(key, p, bad)).rejects.toThrow("decryption failed");
    }
  });

  it("rejects unknown versions and algorithms", async () => {
    const key = randomBytes(32);
    const p = await seal(key, utf8("s"), "k", ctx);
    await expect(open(key, { ...p, v: 2 as unknown as 1 }, ctx)).rejects.toThrow("unsupported");
    await expect(open(key, { ...p, alg: "A128GCM" as unknown as "A256GCM" }, ctx)).rejects.toThrow("unsupported");
    expect(() => decodePayload(toB64u(utf8('{"v":2}')))).toThrow("malformed");
    expect(() => decodePayload("!!!")).toThrow();
  });

  it("transport encoding round-trips", async () => {
    const key = randomBytes(32);
    const s = await wrap(key, utf8("abc"), "k", ctx);
    expect(new TextDecoder().decode(await unwrap(key, s, ctx))).toBe("abc");
    expect(decodePayload(encodePayload(decodePayload(s)))).toEqual(decodePayload(s));
  });

  it("rejects wrong key sizes and '|' in context", async () => {
    await expect(seal(randomBytes(16), utf8("x"), "k", ctx)).rejects.toThrow();
    await expect(seal(randomBytes(32), utf8("x"), "k", { ...ctx, resourceId: "a|b" })).rejects.toThrow();
  });
});

describe("sealed boxes (key envelopes)", () => {
  it("delivers a key only to the intended recipient", async () => {
    const alice = await generateKeyPair();
    const bob = await generateKeyPair();
    const vk = randomBytes(32);
    const c = { resourceType: "vault-key", resourceId: "vault-1" };
    const env = await sealToPublicKey(bob.publicKey, vk, c);
    expect(toHex(await openSealed(bob.privateKey, bob.publicKey, env, c))).toBe(toHex(vk));
    await expect(openSealed(alice.privateKey, alice.publicKey, env, c)).rejects.toThrow();
    await expect(openSealed(bob.privateKey, bob.publicKey, env, { ...c, resourceId: "vault-2" })).rejects.toThrow();
  });
  it("detects tampering and uses a fresh ephemeral key each time", async () => {
    const bob = await generateKeyPair();
    const c = { resourceType: "vault-key", resourceId: "v" };
    const a = await sealToPublicKey(bob.publicKey, randomBytes(32), c);
    const b = await sealToPublicKey(bob.publicKey, randomBytes(32), c);
    expect(a.slice(0, 60)).not.toBe(b.slice(0, 60));
    const bytes = fromB64u(a);
    bytes[bytes.length - 1]! ^= 1;
    await expect(openSealed(bob.privateKey, bob.publicKey, toB64u(bytes), c)).rejects.toThrow();
  });
  it("fingerprints are stable and key-specific", async () => {
    const k = await generateKeyPair();
    expect(await fingerprint(k.publicKey)).toBe(await fingerprint(k.publicKey));
    expect(await fingerprint(k.publicKey)).not.toBe(await fingerprint((await generateKeyPair()).publicKey));
  });
});

describe("account password and vault passphrase", () => {
  const keysOf = (m: Awaited<ReturnType<typeof createAccount>>["material"], over: Partial<Record<string, unknown>> = {}) => ({
    kdfSalt: m.kdfSalt,
    kdfParams: m.kdfParams,
    vaultKdfSalt: m.vaultKdfSalt ?? null,
    vaultKdfParams: m.vaultKdfParams ?? null,
    wrappedAccountKey: m.wrappedAccountKey,
    wrappedPrivateKey: m.wrappedPrivateKey,
    publicKey: m.publicKey,
    ...over,
  });

  it("without a passphrase the account password unlocks, as before", async () => {
    const acct = await createAccount("account pw", FAST);
    expect(hasVaultPassphrase(acct.material)).toBe(false);
    const u = await unlockAccount("account pw", keysOf(acct.material));
    expect(u.accountKey).toEqual(acct.unlocked.accountKey);
  });

  it("with a passphrase only the passphrase unlocks; the password only signs in", async () => {
    const acct = await createAccount("account pw", FAST, "vault passphrase");
    expect(hasVaultPassphrase(acct.material)).toBe(true);
    expect(acct.material.vaultKdfSalt).not.toBe(acct.material.kdfSalt);
    expect(await deriveLoginAuthKey("account pw", acct.material.kdfSalt, FAST)).toBe(acct.material.authKey);
    await expect(unlockAccount("account pw", keysOf(acct.material))).rejects.toThrow();
    expect((await unlockAccount("vault passphrase", keysOf(acct.material))).accountKey).toEqual(acct.unlocked.accountKey);
  });

  it("changing one secret leaves the other alone", async () => {
    const acct = await createAccount("account pw", FAST);
    const pp = await rewrapForNewPassphrase(acct.unlocked.accountKey, "new passphrase", FAST);
    const keys = keysOf(acct.material, pp);
    expect((await unlockAccount("new passphrase", keys)).accountKey).toEqual(acct.unlocked.accountKey);
    await expect(unlockAccount("account pw", keys)).rejects.toThrow();
    const pw = await newAccountPassword("new account pw", FAST);
    expect(await deriveLoginAuthKey("new account pw", pw.kdfSalt, FAST)).toBe(pw.authKey);
    expect((await unlockAccount("new passphrase", { ...keys, kdfSalt: pw.kdfSalt })).accountKey).toEqual(acct.unlocked.accountKey);
  });
});

describe("account lifecycle", () => {
  it("create -> login derivation -> unlock", async () => {
    const acct = await createAccount("pw-one", FAST);
    const authKey = await deriveLoginAuthKey("pw-one", acct.material.kdfSalt, FAST);
    expect(authKey).toBe(acct.material.authKey);
    const unlocked = await unlockAccount("pw-one", acct.material);
    expect(toHex(unlocked.accountKey)).toBe(toHex(acct.unlocked.accountKey));
    expect(toHex(unlocked.privateKey)).toBe(toHex(acct.unlocked.privateKey));
  });

  it("a wrong password produces a different auth key and cannot unlock", async () => {
    const acct = await createAccount("right", FAST);
    expect(await deriveLoginAuthKey("wrong", acct.material.kdfSalt, FAST)).not.toBe(acct.material.authKey);
    await expect(unlockAccount("wrong", acct.material)).rejects.toThrow("decryption failed");
  });

  it("never exposes the master password, account key or recovery key in server material", async () => {
    const acct = await createAccount("super secret pw", FAST);
    const blob = JSON.stringify(acct.material);
    expect(blob).not.toContain("super secret pw");
    expect(blob).not.toContain(toB64u(acct.unlocked.accountKey));
    expect(blob).not.toContain(acct.recoveryKey);
  });

  it("recovery key restores the account key, then a new password re-wraps it", async () => {
    const acct = await createAccount("old-pw", FAST);
    const ak = await recoverAccountKey(acct.recoveryKey, acct.material.recoveryEnvelope);
    expect(toHex(ak)).toBe(toHex(acct.unlocked.accountKey));

    const next = await rewrapForNewPassword(ak, "new-pw", FAST);
    const unlocked = await unlockAccount("new-pw", { ...acct.material, ...next });
    expect(toHex(unlocked.accountKey)).toBe(toHex(ak));
    await expect(unlockAccount("old-pw", { ...acct.material, ...next })).rejects.toThrow();
    expect(next.authKey).not.toBe(acct.material.authKey);
  });

  it("a wrong recovery key fails", async () => {
    const acct = await createAccount("pw", FAST);
    await expect(recoverAccountKey(toB64u(randomBytes(32)), acct.material.recoveryEnvelope)).rejects.toThrow();
  });
});
