import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  createFolderSchema,
  createItemSchema,
  deleteSchema,
  idSchema,
  updateFolderSchema,
  updateItemSchema,
  type CreateFolderRequest,
  type CreateItemRequest,
  type DeleteRequest,
  type UpdateFolderRequest,
  type UpdateItemRequest,
} from "@pm/validation";
import { Prisma } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { folderDto, itemDto, unb64 } from "./mappers";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const idTaken = () => new ConflictException({ code: "ID_TAKEN", message: "Identifier already in use" });
const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

/**
 * Bumps the vault change counter. The row lock serializes writers of one vault, so
 * `seq` values are unique and monotonic, which is what makes cursor sync correct.
 */
async function nextSeq(tx: Prisma.TransactionClient, vaultId: string): Promise<number> {
  const v = await tx.vault.update({ where: { id: vaultId }, data: { revision: { increment: 1 } }, select: { revision: true } });
  return v.revision;
}

@Controller()
@UseGuards(SessionGuard)
export class ItemsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /** A folder reference must point at a live folder in the same vault (never another vault's). */
  private async assertFolder(vaultId: string, folderId: string | null | undefined): Promise<void> {
    if (!folderId) return;
    const f = await this.prisma.folder.findFirst({ where: { id: folderId, vaultId, deletedAt: null }, select: { id: true } });
    if (!f) throw new NotFoundException({ code: "FOLDER_NOT_FOUND", message: "Folder not found" });
  }

  @Post("vaults/:vaultId/items")
  async create(
    @Param("vaultId", new ZodPipe(idSchema)) vaultId: string,
    @Body(new ZodPipe(createItemSchema)) body: CreateItemRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    await this.access.require(userId, vaultId, "item.create", { folderId: body.folderId });
    await this.assertFolder(vaultId, body.folderId);
    try {
      const item = await this.prisma.$transaction(async (tx) => {
        const seq = await nextSeq(tx, vaultId);
        const created = await tx.item.create({
          data: {
            id: body.id,
            vaultId,
            folderId: body.folderId,
            type: body.type,
            wrappedDek: unb64(body.wrappedDek),
            payloadCt: unb64(body.payloadCt),
            keyVersion: body.keyVersion,
            revision: 1,
            seq,
          },
        });
        await this.audit.append({ actorId: userId, action: "item.create", resource: `item:${created.id}`, outcome: "success", ip: req.ip }, tx);
        return created;
      });
      return itemDto(item);
    } catch (e) {
      if (isUnique(e)) throw idTaken();
      throw e;
    }
  }

  @Get("items/:id")
  async get(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    const item = await this.prisma.item.findUnique({ where: { id } });
    if (!item) throw notFound();
    await this.access.require(req.session.userId, item.vaultId, "item.read", { folderId: item.folderId, itemId: id });
    return itemDto(item);
  }

  /** Optimistic concurrency: succeeds only if `baseRevision` is still current, otherwise 409 with the current version. */
  @Put("items/:id")
  async update(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(updateItemSchema)) body: UpdateItemRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    const item = await this.prisma.item.findUnique({ where: { id } });
    if (!item || item.deletedAt) throw notFound();
    await this.access.require(userId, item.vaultId, "item.update", { folderId: item.folderId, itemId: id });
    if (body.folderId !== undefined && body.folderId !== item.folderId) {
      await this.access.require(userId, item.vaultId, "item.update", { folderId: body.folderId, itemId: id });
      await this.assertFolder(item.vaultId, body.folderId);
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const seq = await nextSeq(tx, item.vaultId);
      const { count } = await tx.item.updateMany({
        where: { id, revision: body.baseRevision, deletedAt: null },
        data: {
          wrappedDek: unb64(body.wrappedDek),
          payloadCt: unb64(body.payloadCt),
          keyVersion: body.keyVersion,
          ...(body.folderId !== undefined ? { folderId: body.folderId } : {}),
          revision: { increment: 1 },
          seq,
        },
      });
      if (count !== 1) return null; // rolls back the counter bump below
      await this.audit.append({ actorId: userId, action: "item.update", resource: `item:${id}`, outcome: "success", ip: req.ip }, tx);
      return tx.item.findUniqueOrThrow({ where: { id } });
    });

    if (!result) {
      const current = await this.prisma.item.findUnique({ where: { id } });
      throw new ConflictException({
        code: "REVISION_CONFLICT",
        message: "The item changed since you loaded it",
        details: current ? itemDto(current) : undefined,
      });
    }
    return itemDto(result);
  }

  @Delete("items/:id")
  @HttpCode(200)
  async remove(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(deleteSchema)) body: DeleteRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    const item = await this.prisma.item.findUnique({ where: { id } });
    if (!item || item.deletedAt) throw notFound();
    await this.access.require(userId, item.vaultId, "item.delete", { folderId: item.folderId, itemId: id });

    const result = await this.prisma.$transaction(async (tx) => {
      const seq = await nextSeq(tx, item.vaultId);
      const { count } = await tx.item.updateMany({
        where: { id, revision: body.baseRevision, deletedAt: null },
        // Tombstone: keep the row for sync, drop the ciphertext.
        data: { deletedAt: new Date(), wrappedDek: Buffer.alloc(0), payloadCt: Buffer.alloc(0), revision: { increment: 1 }, seq },
      });
      if (count !== 1) return null;
      await tx.attachment.updateMany({ where: { itemId: id, deletedAt: null }, data: { deletedAt: new Date(), content: null } });
      await this.audit.append({ actorId: userId, action: "item.delete", resource: `item:${id}`, outcome: "success", ip: req.ip }, tx);
      return tx.item.findUniqueOrThrow({ where: { id } });
    });
    if (!result) {
      const current = await this.prisma.item.findUnique({ where: { id } });
      throw new ConflictException({
        code: "REVISION_CONFLICT",
        message: "The item changed since you loaded it",
        details: current ? itemDto(current) : undefined,
      });
    }
    return itemDto(result);
  }

  // ---- folders ----

  @Post("vaults/:vaultId/folders")
  async createFolder(
    @Param("vaultId", new ZodPipe(idSchema)) vaultId: string,
    @Body(new ZodPipe(createFolderSchema)) body: CreateFolderRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    await this.access.require(userId, vaultId, "folder.create", { folderId: body.parentId });
    await this.assertFolder(vaultId, body.parentId);
    try {
      const folder = await this.prisma.$transaction(async (tx) => {
        const seq = await nextSeq(tx, vaultId);
        const created = await tx.folder.create({
          data: { id: body.id, vaultId, parentId: body.parentId, nameCt: unb64(body.nameCt), revision: 1, seq },
        });
        await this.audit.append({ actorId: userId, action: "folder.create", resource: `folder:${created.id}`, outcome: "success", ip: req.ip }, tx);
        return created;
      });
      return folderDto(folder);
    } catch (e) {
      if (isUnique(e)) throw idTaken();
      throw e;
    }
  }

  @Put("folders/:id")
  async updateFolder(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(updateFolderSchema)) body: UpdateFolderRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    const folder = await this.prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.deletedAt) throw notFound();
    await this.access.require(userId, folder.vaultId, "folder.update", { folderId: id });
    if (body.parentId !== undefined && body.parentId !== null) {
      if (body.parentId === id) throw new ConflictException({ code: "FOLDER_CYCLE", message: "A folder cannot contain itself" });
      await this.assertFolder(folder.vaultId, body.parentId);
      await this.assertNoCycle(folder.vaultId, id, body.parentId);
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const seq = await nextSeq(tx, folder.vaultId);
      const { count } = await tx.folder.updateMany({
        where: { id, revision: body.baseRevision, deletedAt: null },
        data: { nameCt: unb64(body.nameCt), ...(body.parentId !== undefined ? { parentId: body.parentId } : {}), revision: { increment: 1 }, seq },
      });
      if (count !== 1) return null;
      await this.audit.append({ actorId: userId, action: "folder.update", resource: `folder:${id}`, outcome: "success", ip: req.ip }, tx);
      return tx.folder.findUniqueOrThrow({ where: { id } });
    });
    if (!result) {
      const current = await this.prisma.folder.findUnique({ where: { id } });
      throw new ConflictException({
        code: "REVISION_CONFLICT",
        message: "The folder changed since you loaded it",
        details: current ? folderDto(current) : undefined,
      });
    }
    return folderDto(result);
  }

  @Delete("folders/:id")
  @HttpCode(200)
  async removeFolder(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(deleteSchema)) body: DeleteRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    const folder = await this.prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.deletedAt) throw notFound();
    await this.access.require(userId, folder.vaultId, "folder.delete", { folderId: id });

    const result = await this.prisma.$transaction(async (tx) => {
      const seq = await nextSeq(tx, folder.vaultId);
      const live =
        (await tx.item.count({ where: { folderId: id, deletedAt: null } })) +
        (await tx.folder.count({ where: { parentId: id, deletedAt: null } }));
      if (live > 0) throw new ConflictException({ code: "FOLDER_NOT_EMPTY", message: "Folder is not empty" });
      const { count } = await tx.folder.updateMany({
        where: { id, revision: body.baseRevision, deletedAt: null },
        data: { deletedAt: new Date(), nameCt: Buffer.alloc(0), revision: { increment: 1 }, seq },
      });
      if (count !== 1) return null;
      await this.audit.append({ actorId: userId, action: "folder.delete", resource: `folder:${id}`, outcome: "success", ip: req.ip }, tx);
      return tx.folder.findUniqueOrThrow({ where: { id } });
    });
    if (!result) {
      const current = await this.prisma.folder.findUnique({ where: { id } });
      throw new ConflictException({
        code: "REVISION_CONFLICT",
        message: "The folder changed since you loaded it",
        details: current ? folderDto(current) : undefined,
      });
    }
    return folderDto(result);
  }

  /** Walks up from the new parent; reaching `id` means the move would create a loop. */
  private async assertNoCycle(vaultId: string, id: string, newParentId: string): Promise<void> {
    let current: string | null = newParentId;
    for (let i = 0; current && i < 64; i++) {
      if (current === id) throw new ConflictException({ code: "FOLDER_CYCLE", message: "A folder cannot be moved into itself" });
      const f: { parentId: string | null } | null = await this.prisma.folder.findFirst({ where: { id: current, vaultId }, select: { parentId: true } });
      current = f?.parentId ?? null;
    }
  }
}
