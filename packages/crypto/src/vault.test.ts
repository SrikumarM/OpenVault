import { describe, expect, it } from "vitest";
import {
  createVault,
  decryptFolderName,
  decryptItem,
  encryptFolderName,
  encryptItem,
  entropyBits,
  poolSize,
  generatePassword,
  generateKeyPair,
  openVault,
  randomInt,
  randomBytes,
  type ServerVault,
} from "./index";

const uuid = () => crypto.randomUUID();

describe("vault and item encryption", () => {
  it("creates a vault only its owner can open", async () => {
    const owner = await generateKeyPair();
    const stranger = await generateKeyPair();
    const id = uuid();
    const created = await createVault(id, owner.publicKey, { name: "Personal" });
    const server: ServerVault = { id, metaCt: created.request.metaCt, envelopes: [{ keyVersion: 1, envelope: created.request.envelope }] };

    const opened = await openVault(owner.privateKey, owner.publicKey, server);
    expect(opened.meta.name).toBe("Personal");
    expect(Buffer.from(opened.keys.get(1)!).equals(Buffer.from(created.vaultKey))).toBe(true);
    await expect(openVault(stranger.privateKey, stranger.publicKey, server)).rejects.toThrow();
    // an envelope moved to another vault id does not open
    await expect(openVault(owner.privateKey, owner.publicKey, { ...server, id: uuid() })).rejects.toThrow();
  });

  it("round-trips an item and never leaks plaintext into the upload", async () => {
    const vk = randomBytes(32);
    const itemId = uuid();
    const secret = { title: "Bank", password: "p@ss-w0rd-UNIQUE" };
    const enc = await encryptItem(vk, 1, itemId, 1, secret);
    expect(JSON.stringify(enc)).not.toContain("UNIQUE");
    const out = await decryptItem<typeof secret>(new Map([[1, vk]]), { id: itemId, revision: 1, ...enc });
    expect(out).toEqual(secret);
  });

  it("uses a fresh data key for every revision", async () => {
    const vk = randomBytes(32);
    const a = await encryptItem(vk, 1, "i", 1, { x: 1 });
    const b = await encryptItem(vk, 1, "i", 1, { x: 1 });
    expect(a.wrappedDek).not.toBe(b.wrappedDek);
    expect(a.payloadCt).not.toBe(b.payloadCt);
  });

  it("binds ciphertext to the item id and revision (no replay or swapping)", async () => {
    const vk = randomBytes(32);
    const enc = await encryptItem(vk, 1, "item-a", 2, { x: 1 });
    const keys = new Map([[1, vk]]);
    await expect(decryptItem(keys, { id: "item-b", revision: 2, ...enc })).rejects.toThrow();
    await expect(decryptItem(keys, { id: "item-a", revision: 1, ...enc })).rejects.toThrow(); // old revision
    await expect(decryptItem(keys, { id: "item-a", revision: 3, ...enc })).rejects.toThrow();
  });

  it("supports several vault key versions after a rotation", async () => {
    const v1 = randomBytes(32);
    const v2 = randomBytes(32);
    const old = await encryptItem(v1, 1, "i", 1, { n: "old" });
    const fresh = await encryptItem(v2, 2, "j", 1, { n: "new" });
    const keys = new Map([[1, v1], [2, v2]]);
    expect(await decryptItem(keys, { id: "i", revision: 1, ...old })).toEqual({ n: "old" });
    expect(await decryptItem(keys, { id: "j", revision: 1, ...fresh })).toEqual({ n: "new" });
    await expect(decryptItem(new Map([[2, v2]]), { id: "i", revision: 1, ...old })).rejects.toThrow("missing");
  });

  it("encrypts folder names bound to the folder", async () => {
    const vk = randomBytes(32);
    const ct = await encryptFolderName(vk, 1, "f1", 1, "Banking");
    const keys = new Map([[1, vk]]);
    expect(await decryptFolderName(keys, { id: "f1", revision: 1 }, ct)).toBe("Banking");
    await expect(decryptFolderName(keys, { id: "f2", revision: 1 }, ct)).rejects.toThrow();
  });
});

describe("password generator", () => {
  it("honours length and selected character classes", () => {
    for (let i = 0; i < 200; i++) {
      const p = generatePassword({ length: 12 });
      expect(p).toHaveLength(12);
      expect(p).toMatch(/[a-z]/);
      expect(p).toMatch(/[A-Z]/);
      expect(p).toMatch(/[0-9]/);
      expect(p).toMatch(/[^A-Za-z0-9]/);
    }
    expect(generatePassword({ length: 30, upper: false, symbols: false, digits: false })).toMatch(/^[a-z]{30}$/);
  });

  it("excludes ambiguous characters when asked", () => {
    for (let i = 0; i < 100; i++) expect(generatePassword({ length: 40, excludeAmbiguous: true })).not.toMatch(/[0O1lI|`'"]/);
  });

  it("rejects impossible requests", () => {
    expect(() => generatePassword({ lower: false, upper: false, digits: false, symbols: false })).toThrow();
    expect(() => generatePassword({ length: 2 })).toThrow(); // fewer slots than classes
    expect(() => generatePassword({ length: 1000 })).toThrow();
  });

  it("does not repeat and is not biased toward any character", () => {
    expect(new Set(Array.from({ length: 500 }, () => generatePassword())).size).toBe(500);
    // 10-symbol alphabet, 100k draws: each bucket should be near 10k (a modulo-biased draw would drift)
    const counts = new Array(10).fill(0);
    for (let i = 0; i < 100_000; i++) counts[randomInt(10)]++;
    for (const c of counts) expect(Math.abs(c - 10_000)).toBeLessThan(500);
  });

  it("reports entropy", () => {
    expect(entropyBits({ length: 20, symbols: false })).toBeCloseTo(20 * Math.log2(62), 0);
    expect(entropyBits({ length: 10, lower: false, upper: false, symbols: false })).toBeCloseTo(10 * Math.log2(10), 0);
  });

  it("can use every character at most once", () => {
    const digitsOnly = { lower: false, upper: false, symbols: false, unique: true };
    for (let i = 0; i < 500; i++) {
      const p = generatePassword({ length: 24, unique: true });
      expect(new Set(p).size).toBe(24);
      expect(p).toMatch(/[a-z]/);
      expect(p).toMatch(/[A-Z]/);
      expect(p).toMatch(/[0-9]/);
      expect(p).toMatch(/[^A-Za-z0-9]/);
    }
    expect([...generatePassword({ ...digitsOnly, length: 10 })].sort().join("")).toBe("0123456789");
    expect(() => generatePassword({ ...digitsOnly, length: 11 })).toThrow(/At most 10 characters/);
    expect(poolSize({ ...digitsOnly, excludeAmbiguous: true })).toBe(8); // no 0 or 1
    // each character has one choice fewer than the one before
    expect(entropyBits({ ...digitsOnly, length: 3 })).toBeCloseTo(Math.log2(10 * 9 * 8), 1);
    expect(entropyBits({ length: 20, unique: true })).toBeLessThan(entropyBits({ length: 20 }));
  });
});

import { decryptExport, encryptExport } from "./index";

describe("password-protected export", () => {
  it("round-trips, and fails for a wrong password or a modified file", async () => {
    const data = { items: [{ title: "A", password: "UNIQUE-secret" }] };
    const file = await encryptExport("export pass", data);
    expect(JSON.stringify(file)).not.toContain("UNIQUE");
    expect(await decryptExport("export pass", file)).toEqual(data);
    await expect(decryptExport("wrong", file)).rejects.toThrow();
    await expect(decryptExport("export pass", { ...file, ct: file.ct.slice(0, -4) + "AAAA" })).rejects.toThrow();
  });
});

import { decryptAttachmentContent, decryptAttachmentMeta, encryptAttachment, rotateVaultKey } from "./index";

describe("attachments", () => {
  const keys = (k: Uint8Array) => new Map([[1, k]]);
  it("round-trips, hides name and content, and is bound to its id", async () => {
    const vk = new Uint8Array(32).fill(7);
    const data = new TextEncoder().encode("PASSPORT-UNIQUE-0001");
    const enc = await encryptAttachment(vk, 1, "att-1", data, { name: "passport.pdf", type: "application/pdf", size: data.length });
    const ref = { id: "att-1", keyVersion: 1, wrappedKey: enc.wrappedKey, metaCt: enc.metaCt };
    expect(Buffer.from(enc.content).toString("latin1")).not.toContain("PASSPORT");
    expect(enc.metaCt + enc.wrappedKey).not.toContain("passport");
    expect(await decryptAttachmentMeta(keys(vk), ref)).toEqual({ name: "passport.pdf", type: "application/pdf", size: data.length });
    expect(new TextDecoder().decode(await decryptAttachmentContent(keys(vk), ref, enc.content))).toBe("PASSPORT-UNIQUE-0001");

    // moving the ciphertext to another attachment id, truncating or flipping a bit all fail
    await expect(decryptAttachmentContent(keys(vk), { ...ref, id: "att-2" }, enc.content)).rejects.toThrow();
    await expect(decryptAttachmentContent(keys(vk), ref, enc.content.slice(0, 20))).rejects.toThrow();
    const flipped = enc.content.slice();
    flipped[flipped.length - 1]! ^= 1;
    await expect(decryptAttachmentContent(keys(vk), ref, flipped)).rejects.toThrow();
    await expect(decryptAttachmentContent(keys(new Uint8Array(32)), ref, enc.content)).rejects.toThrow();
  });

  it("survives vault key rotation without re-encrypting the file", async () => {
    const vk = new Uint8Array(32).fill(9);
    const data = new TextEncoder().encode("kept");
    const enc = await encryptAttachment(vk, 1, "att-9", data, { name: "a", type: "t", size: 4 });
    const { vaultKey, request } = await rotateVaultKey({
      vaultId: "v1",
      meta: { name: "V" },
      keys: keys(vk),
      items: [],
      folders: [],
      attachments: [{ id: "att-9", keyVersion: 1, wrappedKey: enc.wrappedKey }],
      members: [],
      newKeyVersion: 2,
    });
    const rewrapped = request.attachments[0]!;
    const ref = { id: "att-9", keyVersion: 2, wrappedKey: rewrapped.wrappedKey, metaCt: enc.metaCt };
    expect(new TextDecoder().decode(await decryptAttachmentContent(new Map([[2, vaultKey]]), ref, enc.content))).toBe("kept");
    await expect(decryptAttachmentContent(keys(vk), { ...ref, keyVersion: 1 }, enc.content)).rejects.toThrow();
  });
});

describe("organization recovery escrow", () => {
  it("lets the escrow key holder reach an enrolled account key and issue a new recovery key", async () => {
    const { createAccount, createEscrowKey, sealAccountKeyToEscrow, openEscrowedAccountKey, issueRecoveryKey, recoverAccountKey, recoveryAuthKeyFor } = await import("./index");
    const orgId = uuid();
    const member = await createAccount("correct horse battery staple");
    const escrow = await createEscrowKey();

    const envelope = await sealAccountKeyToEscrow(escrow.publicKey, member.unlocked.accountKey, orgId);
    const ak = await openEscrowedAccountKey(escrow.escrowKey, envelope, orgId);
    expect(Buffer.from(ak)).toEqual(Buffer.from(member.unlocked.accountKey));

    const issued = await issueRecoveryKey(ak);
    expect(await recoveryAuthKeyFor(issued.recoveryKey)).toBe(issued.recoveryAuthKey);
    expect(Buffer.from(await recoverAccountKey(issued.recoveryKey, issued.recoveryEnvelope))).toEqual(Buffer.from(ak));
  });

  it("is bound to the organization and to the escrow key", async () => {
    const { createAccount, createEscrowKey, sealAccountKeyToEscrow, openEscrowedAccountKey } = await import("./index");
    const member = await createAccount("correct horse battery staple");
    const escrow = await createEscrowKey();
    const other = await createEscrowKey();
    const envelope = await sealAccountKeyToEscrow(escrow.publicKey, member.unlocked.accountKey, uuid());
    await expect(openEscrowedAccountKey(escrow.escrowKey, envelope, uuid())).rejects.toThrow();
    await expect(openEscrowedAccountKey(other.escrowKey, envelope, uuid())).rejects.toThrow();
    await expect(openEscrowedAccountKey("garbage", envelope, uuid())).rejects.toThrow();
  });
});

describe("passkey sign-in (PRF)", () => {
  it("unlocks without the master password, only with the same authenticator output and credential", async () => {
    const { createAccount, newPasskeySalt, wrapAccountKeyForPasskey, unwrapAccountKeyFromPasskey, unlockWithAccountKey, randomBytes } = await import("./index");
    const acct = await createAccount("some long password");
    const prf = randomBytes(32); // stands in for the authenticator's PRF output
    const credentialId = "cred-1";
    expect(newPasskeySalt()).toHaveLength(43);

    const envelope = await wrapAccountKeyForPasskey(prf, acct.unlocked.accountKey, credentialId);
    const ak = await unwrapAccountKeyFromPasskey(prf, envelope, credentialId);
    expect(Buffer.from(ak)).toEqual(Buffer.from(acct.unlocked.accountKey));

    const unlocked = await unlockWithAccountKey(ak, { wrappedPrivateKey: acct.material.wrappedPrivateKey, publicKey: acct.material.publicKey });
    expect(Buffer.from(unlocked.privateKey)).toEqual(Buffer.from(acct.unlocked.privateKey));

    await expect(unwrapAccountKeyFromPasskey(randomBytes(32), envelope, credentialId)).rejects.toThrow();
    await expect(unwrapAccountKeyFromPasskey(prf, envelope, "cred-2")).rejects.toThrow(); // bound to the credential
    await expect(unwrapAccountKeyFromPasskey(randomBytes(16), envelope, credentialId)).rejects.toThrow();
  });
});

describe("item history and recycle bin across rotation", () => {
  it("re-wraps old revisions under the new key, each still bound to its own revision", async () => {
    const { encryptItem, decryptItem } = await import("./index");
    const vk = new Uint8Array(32).fill(5);
    const id = uuid();
    const old = await encryptItem(vk, 1, id, 3, { title: "before" });
    const { vaultKey, request } = await rotateVaultKey({
      vaultId: "v1",
      meta: { name: "V" },
      keys: new Map([[1, vk]]),
      items: [],
      folders: [],
      versions: [{ id: "ver-1", itemId: id, revision: 3, keyVersion: 1, wrappedDek: old.wrappedDek }],
      members: [],
      newKeyVersion: 2,
    });
    const row = { id, revision: 3, keyVersion: 2, wrappedDek: request.versions[0]!.wrappedDek, payloadCt: old.payloadCt };
    expect(await decryptItem(new Map([[2, vaultKey]]), row)).toEqual({ title: "before" });
    // the old key no longer opens the re-wrapped row, and a row is not interchangeable with another revision
    await expect(decryptItem(new Map([[1, vk]]), { ...row, keyVersion: 1 })).rejects.toThrow();
    await expect(decryptItem(new Map([[2, vaultKey]]), { ...row, revision: 4 })).rejects.toThrow();
  });
});

describe("passphrases and strength", () => {
  it("draws words from the list with the chosen shape and reports honest entropy", async () => {
    const { generatePassphrase, passphraseEntropyBits, estimateEntropyBits, strengthOf } = await import("./index");
    const { EFF_SHORT_WORDLIST } = await import("./wordlist");
    expect(EFF_SHORT_WORDLIST).toHaveLength(1296);
    expect(new Set(EFF_SHORT_WORDLIST).size).toBe(1296);

    const plain = generatePassphrase({ words: 6, separator: " " }).split(" ");
    expect(plain).toHaveLength(6);
    expect(plain.every((w) => EFF_SHORT_WORDLIST.includes(w))).toBe(true);

    const fancy = generatePassphrase({ words: 4, separator: ".", capitalize: true, includeNumber: true }).split(".");
    expect(fancy).toHaveLength(4);
    expect(fancy.every((w) => /^[A-Z]/.test(w))).toBe(true);
    expect(fancy.filter((w) => /[0-9]$/.test(w))).toHaveLength(1);

    expect(passphraseEntropyBits({ words: 5 })).toBeCloseTo(51.7, 1);
    expect(passphraseEntropyBits({ words: 5, includeNumber: true })).toBeGreaterThan(passphraseEntropyBits({ words: 5 }));
    expect(() => generatePassphrase({ words: 2 })).toThrow();
    expect(() => generatePassphrase({ words: 13 })).toThrow();
    // no two calls agree in practice
    expect(new Set(Array.from({ length: 20 }, () => generatePassphrase())).size).toBe(20);

    expect(strengthOf(estimateEntropyBits("aaaaaaaaaaaa"))).toBe("very weak");
    expect(strengthOf(estimateEntropyBits("password"))).toBe("weak");
    expect(strengthOf(estimateEntropyBits("c0rrect-Horse-battery-Staple!"))).toBe("excellent");
    expect(estimateEntropyBits("")).toBe(0);
  });
});

describe("templates", () => {
  it("round-trips encrypted, is bound to its id and revision, and hides its field names", async () => {
    const { encryptTemplate, decryptTemplate, validateTemplate } = await import("./index");
    const vk = new Uint8Array(32).fill(3);
    const def = { name: "Server login", fields: [{ id: "f1", label: "Root password", kind: "password" as const, sensitive: true }] };
    const ct = await encryptTemplate(vk, 1, "t-1", 1, def);
    expect(ct).not.toContain("Server");
    expect(await decryptTemplate(new Map([[1, vk]]), { id: "t-1", revision: 1 }, ct)).toEqual(def);
    await expect(decryptTemplate(new Map([[1, vk]]), { id: "t-2", revision: 1 }, ct)).rejects.toThrow();
    await expect(decryptTemplate(new Map([[1, vk]]), { id: "t-1", revision: 2 }, ct)).rejects.toThrow();
    await expect(decryptTemplate(new Map([[2, vk]]), { id: "t-1", revision: 1 }, ct)).rejects.toThrow();
    expect(validateTemplate(def)).toBeNull();
  });

  it("rejects definitions that would break the form", async () => {
    const { validateTemplate, STARTER_TEMPLATES, newFieldId } = await import("./index");
    const f = (o: object) => ({ id: "a1", label: "A", kind: "text" as const, ...o });
    const ok = { name: "T", fields: [f({})] };
    expect(validateTemplate({ ...ok, name: " " })).toMatch(/name/);
    expect(validateTemplate({ name: "T", fields: [] })).toMatch(/at least one/);
    expect(validateTemplate({ name: "T", fields: [f({}), f({ id: "a2" })] })).toMatch(/twice/); // same label
    expect(validateTemplate({ name: "T", fields: [f({}), f({ label: "B" })] })).toMatch(/share a key/);
    expect(validateTemplate({ name: "T", fields: [f({ id: "Bad Key" })] })).toMatch(/invalid key/);
    expect(validateTemplate({ name: "T", fields: [f({ label: "title" })] })).toMatch(/Title/);
    expect(validateTemplate({ name: "T", fields: [f({ kind: "select" })] })).toMatch(/choice/);
    expect(validateTemplate({ name: "T", fields: [f({ kind: "select", options: ["x", "y"], default: "z" })] })).toMatch(/default/);
    expect(validateTemplate({ name: "T", fields: [f({ kind: "select", options: ["x", "y"], default: "y" })] })).toBeNull();
    // every starter is itself valid once its fields get keys
    for (const s of STARTER_TEMPLATES) expect(validateTemplate({ name: s.name, fields: s.fields.map((x) => ({ ...x, id: newFieldId() })) })).toBeNull();
  });
});

describe("renaming a vault", () => {
  it("seals the new name under the current key version, bound to the vault", async () => {
    const { encryptVaultMeta } = await import("./index");
    const { unwrap } = await import("./aead");
    const vk = new Uint8Array(32).fill(8);
    const ct = await encryptVaultMeta(vk, 3, "vault-1", { name: "Team passwords" });
    expect(ct).not.toContain("Team");
    const meta = JSON.parse(new TextDecoder().decode(await unwrap(vk, ct, { resourceType: "vault-meta", resourceId: "vault-1", revision: 3 })));
    expect(meta).toEqual({ name: "Team passwords" });
    await expect(unwrap(vk, ct, { resourceType: "vault-meta", resourceId: "vault-2", revision: 3 })).rejects.toThrow();
    await expect(unwrap(vk, ct, { resourceType: "vault-meta", resourceId: "vault-1", revision: 2 })).rejects.toThrow();
  });
});

import { decryptShareRule, encryptShareRule, validateShareRule, type ShareRuleDef } from "./index";

describe("sharing rules", () => {
  const def: ShareRuleDef = {
    name: "Production for Bob",
    scope: { kind: "vault" },
    match: "all",
    conditions: [{ field: "tag", op: "is", value: "prod" }],
    recipients: [{ userId: "u1", email: "bob@example.com", fingerprint: "fp", level: "read" }],
  };
  const key = crypto.getRandomValues(new Uint8Array(32));

  it("opens only with the creator's key, for that rule and revision", async () => {
    const ct = await encryptShareRule(key, "r1", 1, def);
    expect(await decryptShareRule(key, { id: "r1", revision: 1, ruleCt: ct })).toEqual(def);
    await expect(decryptShareRule(key, { id: "r2", revision: 1, ruleCt: ct })).rejects.toThrow();
    await expect(decryptShareRule(key, { id: "r1", revision: 2, ruleCt: ct })).rejects.toThrow();
    await expect(decryptShareRule(crypto.getRandomValues(new Uint8Array(32)), { id: "r1", revision: 1, ruleCt: ct })).rejects.toThrow();
  });

  it("checks what a rule needs", () => {
    expect(validateShareRule(def)).toBeNull();
    expect(validateShareRule({ ...def, conditions: [] })).toMatch(/at least one condition/);
    expect(validateShareRule({ ...def, recipients: [] })).toMatch(/who to share with/);
    expect(validateShareRule({ ...def, conditions: [{ field: "tag", op: "is", value: " " }] })).toMatch(/needs a value/);
  });
});
