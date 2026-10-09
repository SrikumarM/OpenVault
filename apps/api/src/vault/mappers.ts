import type { Folder, Item, Template } from "@prisma/client";

export const b64 = (x: Uint8Array): string => Buffer.from(x).toString("base64url");
export const unb64 = (s: string): Buffer => Buffer.from(s, "base64url");

export function itemDto(i: Item) {
  const deleted = i.deletedAt !== null;
  return {
    id: i.id,
    vaultId: i.vaultId,
    folderId: i.folderId,
    templateId: i.templateId,
    type: i.type,
    // Tombstones carry no ciphertext.
    wrappedDek: deleted ? null : b64(i.wrappedDek),
    payloadCt: deleted ? null : b64(i.payloadCt),
    keyVersion: i.keyVersion,
    revision: i.revision,
    seq: i.seq,
    updatedAt: i.updatedAt.toISOString(),
    deleted,
  };
}

export function folderDto(f: Folder) {
  const deleted = f.deletedAt !== null;
  return {
    id: f.id,
    vaultId: f.vaultId,
    parentId: f.parentId,
    templateId: f.templateId,
    nameCt: deleted ? null : b64(f.nameCt),
    revision: f.revision,
    seq: f.seq,
    updatedAt: f.updatedAt.toISOString(),
    deleted,
  };
}

export function templateDto(t: Template) {
  const deleted = t.deletedAt !== null;
  return {
    id: t.id,
    vaultId: t.vaultId,
    definitionCt: deleted ? null : b64(t.definitionCt),
    revision: t.revision,
    seq: t.seq,
    updatedAt: t.updatedAt.toISOString(),
    deleted,
  };
}
