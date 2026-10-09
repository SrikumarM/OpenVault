import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { PrismaService } from "../common/prisma.service";

type Db = Prisma.TransactionClient | PrismaService;

export const templateMismatch = (message = "That location uses a different template than the item") =>
  new ConflictException({ code: "TEMPLATE_MISMATCH", message });

export const templateLocked = (what: "vault" | "folder") =>
  new ConflictException({
    code: "TEMPLATE_LOCKED",
    message: `The template of a ${what} can only be changed while the ${what} has no items (items in the recycle bin count until they are erased)`,
  });

export const templateInUse = () =>
  new ConflictException({ code: "TEMPLATE_IN_USE", message: "Items already use this template, so it can no longer be changed or deleted. Duplicate it to make a new version." });

/** Items that still exist: live ones and the ones waiting in the recycle bin. Erased items no longer count. */
export const existing = (where: Prisma.ItemWhereInput): Prisma.ItemWhereInput => ({ AND: [where, { OR: [{ deletedAt: null }, { binned: true }] }] });

/** The template that applies to items placed in `folderId`: nearest folder up the tree that has one, else the vault's, else none. */
export async function effectiveTemplate(db: Db, vaultId: string, folderId: string | null | undefined): Promise<string | null> {
  let current = folderId ?? null;
  for (let i = 0; current && i < 64; i++) {
    const f: { parentId: string | null; templateId: string | null } | null = await db.folder.findFirst({
      where: { id: current, vaultId },
      select: { parentId: true, templateId: true },
    });
    if (!f) break;
    if (f.templateId) return f.templateId;
    current = f.parentId;
  }
  const v = await db.vault.findUnique({ where: { id: vaultId }, select: { templateId: true } });
  return v?.templateId ?? null;
}

/** The folder and every folder below it, deleted or not (binned folders still hold binned items). */
export async function subtreeFolderIds(db: Db, vaultId: string, rootId: string): Promise<string[]> {
  const ids = [rootId];
  for (let i = 0; i < ids.length && ids.length < 5000; i++) {
    const kids = await db.folder.findMany({ where: { vaultId, parentId: ids[i]! }, select: { id: true } });
    for (const k of kids) if (!ids.includes(k.id)) ids.push(k.id);
  }
  return ids;
}
