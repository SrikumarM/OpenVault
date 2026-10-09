import { describe, expect, it } from "vitest";
import { generateKeyPair } from "./asymmetric";
import { randomBytes } from "./encoding";
import {
  decryptAttachmentContentWith,
  decryptAttachmentMetaWith,
  decryptFolderNameWith,
  decryptItemWith,
  decryptScopeTemplate,
  encryptAttachmentWith,
  encryptFolderNameWith,
  encryptItemWith,
  encryptScopeTemplate,
  keyringFromVault,
  kidOf,
  newScopeKey,
  openScopeKeys,
  rewrapGoverned,
  scopeKid,
  sealScopeKeyFor,
  vaultKid,
  wrapScopeKey,
  type Keyring,
} from "./scope";
import type { TemplateDef } from "./template";

const VK = randomBytes(32);
const vaultRing = (): Keyring => keyringFromVault(new Map([[1, VK]]));

describe("scope keys", () => {
  it("a recipient opens only the subtree shared with them; vault members open everything", async () => {
    // vault: an unshared item, and folder F shared with Bob; inside F a nested shared folder G
    const loose = await encryptItemWith(VK, vaultKid(1), "loose", 1, { title: "not shared" });
    const sF = newScopeKey();
    const sG = newScopeKey();
    const fWrap = await wrapScopeKey(VK, vaultKid(1), "F", 1, sF);
    const gWrap = await wrapScopeKey(sF, scopeKid("F", 1), "G", 1, sG);
    const inF = await encryptItemWith(sF, scopeKid("F", 1), "inF", 3, { title: "in F" });
    const inG = await encryptItemWith(sG, scopeKid("G", 1), "inG", 1, { title: "in G" });
    const folderName = await encryptFolderNameWith(sF, scopeKid("F", 1), "F", 1, "Servers");
    expect(kidOf(inF.wrappedDek)).toBe("sk:F:1");

    const bob = await generateKeyPair();
    const env = await sealScopeKeyFor("F", 1, sF, bob.publicKey);

    // Bob: only his envelope; he reaches F and the nested G through F, never the vault key
    const bobs = await openScopeKeys(new Map(), [{ id: "F", keyVersion: 1 }, { id: "G", keyVersion: 1, parentWrap: gWrap }], [{ scopeKeyId: "F", keyVersion: 1, envelope: env }], bob);
    expect(await decryptItemWith(bobs, { id: "inF", revision: 3, ...inF })).toEqual({ title: "in F" });
    expect(await decryptItemWith(bobs, { id: "inG", revision: 1, ...inG })).toEqual({ title: "in G" });
    expect(await decryptFolderNameWith(bobs, { id: "F", revision: 1 }, folderName)).toBe("Servers");
    await expect(decryptItemWith(bobs, { id: "loose", revision: 1, ...loose })).rejects.toThrow(/missing key/);

    // the owner: vault key, then the scope keys through their parent wraps
    const owner = await openScopeKeys(vaultRing(), [{ id: "G", keyVersion: 1, parentWrap: gWrap }, { id: "F", keyVersion: 1, parentWrap: fWrap }]);
    expect(await decryptItemWith(owner, { id: "inG", revision: 1, ...inG })).toEqual({ title: "in G" });
    expect(await decryptItemWith(owner, { id: "loose", revision: 1, ...loose })).toEqual({ title: "not shared" });

    // a stranger's key opens nothing
    const eve = await generateKeyPair();
    const evesRing = await openScopeKeys(new Map(), [], [{ scopeKeyId: "F", keyVersion: 1, envelope: env }], eve);
    expect(evesRing.size).toBe(0);
  });

  it("re-wrapping moves keys to a new scope key without touching payloads, and the old key stops working", async () => {
    const s1 = newScopeKey();
    const ring = vaultRing();
    ring.set(scopeKid("S", 1), s1);
    const item = await encryptItemWith(s1, scopeKid("S", 1), "i", 2, { pw: "x" });
    const name = await encryptFolderNameWith(s1, scopeKid("S", 1), "f", 1, "Docs");
    const att = await encryptAttachmentWith(s1, scopeKid("S", 1), "a", new Uint8Array([1, 2, 3]), { name: "n.txt", type: "text/plain", size: 3 });
    const child = await wrapScopeKey(s1, scopeKid("S", 1), "C", 1, newScopeKey());

    const s2 = newScopeKey();
    const out = await rewrapGoverned(
      ring,
      {
        items: [{ id: "i", revision: 2, wrappedDek: item.wrappedDek }],
        versions: [],
        attachments: [{ id: "a", wrappedKey: att.wrappedKey }],
        folders: [{ id: "f", revision: 1, nameCt: name }],
        scopes: [{ id: "C", keyVersion: 1, parentWrap: child }],
      },
      s2,
      scopeKid("S", 2),
    );
    const next: Keyring = new Map([[scopeKid("S", 2), s2]]);
    expect(await decryptItemWith(next, { id: "i", revision: 2, wrappedDek: out.items[0]!.wrappedDek, payloadCt: item.payloadCt })).toEqual({ pw: "x" });
    expect(await decryptFolderNameWith(next, { id: "f", revision: 1 }, out.folders[0]!.nameCt)).toBe("Docs");
    const moved = { id: "a", wrappedKey: out.attachments[0]!.wrappedKey, metaCt: att.metaCt };
    expect((await decryptAttachmentMetaWith(next, moved)).name).toBe("n.txt");
    expect(await decryptAttachmentContentWith(next, moved, att.content)).toEqual(new Uint8Array([1, 2, 3]));
    expect(kidOf(out.scopes[0]!.parentWrap)).toBe("sk:S:2");
    // someone who kept only the old scope key cannot open the new wraps
    const old: Keyring = new Map([[scopeKid("S", 1), s1]]);
    await expect(decryptItemWith(old, { id: "i", revision: 2, wrappedDek: out.items[0]!.wrappedDek, payloadCt: item.payloadCt })).rejects.toThrow();
  });

  it("template copies for recipients are bound to the scope and its version", async () => {
    const s = newScopeKey();
    const def: TemplateDef = { name: "Server", fields: [{ id: "f1", label: "Host", kind: "text" }] } as TemplateDef;
    const ct = await encryptScopeTemplate(s, "S", 1, "t1", def);
    const ring: Keyring = new Map([[scopeKid("S", 1), s]]);
    expect((await decryptScopeTemplate(ring, "S", "t1", ct)).name).toBe("Server");
    await expect(decryptScopeTemplate(ring, "OTHER", "t1", ct)).rejects.toThrow();
  });
});
