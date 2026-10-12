import { ConflictException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { PrismaService } from "../common/prisma.service";

type Db = Prisma.TransactionClient | PrismaService;

export const templateMissing = () => new NotFoundException({ code: "TEMPLATE_NOT_FOUND", message: "That template is not in this vault" });

export const templateInUse = () =>
  new ConflictException({ code: "TEMPLATE_IN_USE", message: "Items already use this template, so it can no longer be changed or deleted. Duplicate it to make a new version." });

/** Items that still exist: live ones and the ones waiting in the recycle bin. Erased items no longer count. */
export const existing = (where: Prisma.ItemWhereInput): Prisma.ItemWhereInput => ({ AND: [where, { OR: [{ deletedAt: null }, { binned: true }] }] });

/**
 * An item may use any live template of its own vault (each item carries the copy it was made with), or none. A folder's
 * template is only the one offered first for new items, so moving items and folders around is never limited by it.
 */
export async function assertVaultTemplate(db: Db, vaultId: string, templateId: string | null | undefined): Promise<void> {
  if (!templateId) return;
  if (!(await db.template.findFirst({ where: { id: templateId, vaultId, deletedAt: null }, select: { id: true } }))) throw templateMissing();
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
