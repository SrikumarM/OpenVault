import { describe, expect, it } from "vitest";
import { randomBytes } from "./encoding";
import { decryptAttachmentMetaWith, decryptItemWith, encryptAttachmentWith, encryptItemWith, keyringFromVault, kidOf, rewrapItemForVault, vaultKid } from "./scope";
import { findSnapshot, snapshotTemplate, validateTemplate, type TemplateDef } from "./template";

describe("moving an item to another vault", () => {
  it("re-wraps the item, version and file keys for the destination; the payload is unchanged and the source keys no longer fit", async () => {
    const from = randomBytes(32);
    const to = randomBytes(32);
    const src = keyringFromVault(new Map([[1, from]]));
    const dst = keyringFromVault(new Map([[3, to]]));
    const now = await encryptItemWith(from, vaultKid(1), "it", 2, { title: "Core switch", password: "SECRET-2" });
    const old = await encryptItemWith(from, vaultKid(1), "it", 1, { title: "Core switch", password: "SECRET-1" });
    const file = await encryptAttachmentWith(from, vaultKid(1), "f1", new Uint8Array([7, 8, 9]), { name: "config.txt", type: "text/plain", size: 3 });

    const moved = await rewrapItemForVault(
      src,
      { item: { id: "it", revision: 2, wrappedDek: now.wrappedDek }, versions: [{ id: "v1", itemId: "it", revision: 1, wrappedDek: old.wrappedDek }], attachments: [{ id: "f1", wrappedKey: file.wrappedKey }] },
      to,
      vaultKid(3),
    );
    expect(kidOf(moved.wrappedDek)).toBe("vk:3");
    expect(await decryptItemWith(dst, { id: "it", revision: 2, wrappedDek: moved.wrappedDek, payloadCt: now.payloadCt })).toEqual({ title: "Core switch", password: "SECRET-2" });
    expect(await decryptItemWith(dst, { id: "it", revision: 1, wrappedDek: moved.versions[0]!.wrappedDek, payloadCt: old.payloadCt })).toMatchObject({ password: "SECRET-1" });
    expect(await decryptAttachmentMetaWith(dst, { id: "f1", wrappedKey: moved.attachments[0]!.wrappedKey, metaCt: file.metaCt })).toMatchObject({ name: "config.txt" });
    await expect(decryptItemWith(src, { id: "it", revision: 2, wrappedDek: moved.wrappedDek, payloadCt: now.payloadCt })).rejects.toThrow();
  });
});

describe("template copies in a vault", () => {
  const def: TemplateDef = { name: "Server login", fields: [{ id: "host", label: "Host", kind: "text" }] };

  it("remember the library template and revision they came from, and are found again for that revision only", () => {
    const source = { libraryId: "lib", templateId: "t1", revision: 2 };
    const copy = snapshotTemplate({ ...def, origin: "old" }, source);
    expect(copy).toEqual({ name: "Server login", fields: def.fields, source });
    expect(validateTemplate(copy)).toBeNull();
    const vault = [
      { id: "a", def: snapshotTemplate(def, { ...source, revision: 1 }) },
      { id: "b", def: copy },
      { id: "c", def },
    ];
    expect(findSnapshot(vault, source)?.id).toBe("b");
    expect(findSnapshot(vault, { ...source, revision: 3 })).toBeNull();
    expect(findSnapshot(vault, { ...source, libraryId: "other" })).toBeNull();
  });

  it("a damaged source is reported", () => {
    expect(validateTemplate({ ...def, source: { libraryId: "lib", templateId: "t1", revision: 1.5 } })).toMatch(/damaged/);
  });
});

describe("built-in templates", () => {
  it("are valid, have unique ids and fixed field keys", async () => {
    const { BUILTIN_TEMPLATES } = await import("./template");
    expect(new Set(BUILTIN_TEMPLATES.map((t) => t.id)).size).toBe(BUILTIN_TEMPLATES.length);
    for (const t of BUILTIN_TEMPLATES) expect(validateTemplate(t.def), t.id).toBeNull();
    const again = (await import("./template")).BUILTIN_TEMPLATES;
    expect(again[0]!.def.fields.map((f) => f.id)).toEqual(BUILTIN_TEMPLATES[0]!.def.fields.map((f) => f.id));
  });
});
