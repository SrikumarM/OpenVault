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
  deleteFolderSchema,
  deleteSchema,
  idSchema,
  relocateItemSchema,
  updateFolderSchema,
  updateItemSchema,
  type CreateFolderRequest,
  type CreateItemRequest,
  type DeleteFolderRequest,
  type DeleteRequest,
  type RelocateItemRequest,
  type UpdateFolderRequest,
  type UpdateItemRequest,
} from "@pm/validation";
import { Prisma } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { randomUUID } from "node:crypto";
import { b64, folderDto, itemDto, unb64 } from "./mappers";
import { kidOf, scopeBoundary, ScopeService, wrongKey } from "./scopes.service";
import { assertVaultTemplate } from "./template-rules";
import { SettingsService } from "../settings/settings.service";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const idTaken = () => new ConflictException({ code: "ID_TAKEN", message: "Identifier already in use" });
const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

/**
 * Bumps the vault change counter. The row lock serializes writers of one vault, so
 * `seq` values are unique and monotonic, which is what makes cursor sync correct.
 */
export async function nextSeq(tx: Prisma.TransactionClient, vaultId: string): Promise<number> {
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
    private readonly settings: SettingsService,
    private readonly scopes: ScopeService,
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
    await assertVaultTemplate(this.prisma, vaultId, body.templateId);
    try {
      const item = await this.prisma.$transaction(async (tx) => {
        const seq = await nextSeq(tx, vaultId);
        // Checked under the vault lock, so a key rotation cannot slip in between.
        await this.scopes.assertItemKey(vaultId, body.folderId, body.id, unb64(body.wrappedDek), body.keyVersion, tx);
        // Item and folder ids share the scope key's scopeId slot, so an id taken by a folder (in any vault) is taken.
        if (await tx.folder.findUnique({ where: { id: body.id }, select: { id: true } })) throw idTaken();
        const created = await tx.item.create({
          data: {
            id: body.id,
            vaultId,
            folderId: body.folderId,
            templateId: body.templateId,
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
      // Where it goes is checked without the item itself: someone given only this item may not file it elsewhere.
      await this.access.require(userId, item.vaultId, "item.update", { folderId: body.folderId });
      await this.assertFolder(item.vaultId, body.folderId);
      await this.scopes.assertSameScope(item.vaultId, item.folderId, body.folderId ?? null);
    }

    const historyMax = await this.settings.get<number>("retention.item_history");
    const result = await this.prisma.$transaction(async (tx) => {
      const seq = await nextSeq(tx, item.vaultId);
      await this.scopes.assertItemKey(item.vaultId, body.folderId !== undefined ? body.folderId : item.folderId, id, unb64(body.wrappedDek), body.keyVersion, tx);
      // History: keep what the row held before this write. The vault row lock above serializes writers.
      const prev = await tx.item.findFirst({ where: { id, revision: body.baseRevision, deletedAt: null } });
      if (!prev) return null;
      if (historyMax > 0) {
        await tx.itemVersion.create({
          data: { itemId: id, vaultId: prev.vaultId, revision: prev.revision, keyVersion: prev.keyVersion, wrappedDek: prev.wrappedDek, payloadCt: prev.payloadCt, folderId: prev.folderId, reason: "UPDATE", createdBy: userId },
        });
        const stale = await tx.itemVersion.findMany({ where: { itemId: id, reason: "UPDATE" }, orderBy: { revision: "desc" }, skip: historyMax, select: { id: true } });
        if (stale.length) await tx.itemVersion.deleteMany({ where: { id: { in: stale.map((v) => v.id) } } });
      }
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

  /** The small keys of an item (its own, its earlier versions', its files'), for moving it to another vault. */
  @Get("items/:id/keys")
  async keys(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    const item = await this.prisma.item.findUnique({ where: { id } });
    if (!item || item.deletedAt) throw notFound();
    await this.access.require(req.session.userId, item.vaultId, "item.read", { folderId: item.folderId, itemId: id });
    const [versions, attachments] = await Promise.all([
      this.prisma.itemVersion.findMany({ where: { itemId: id, vaultId: item.vaultId }, select: { id: true, itemId: true, revision: true, wrappedDek: true } }),
      this.prisma.attachment.findMany({ where: { itemId: id, vaultId: item.vaultId, deletedAt: null }, select: { id: true, wrappedKey: true } }),
    ]);
    return {
      item: { id, revision: item.revision, wrappedDek: b64(item.wrappedDek) },
      versions: versions.map((v) => ({ id: v.id, itemId: v.itemId, revision: v.revision, wrappedDek: b64(v.wrappedDek) })),
      attachments: attachments.map((a) => ({ id: a.id, wrappedKey: b64(a.wrappedKey) })),
    };
  }

  /**
   * Moves an item, with its history and files, to another vault. The client re-wrapped every small key under the
   * destination vault's key; the server checks it got all of them and that nothing changed meanwhile. Items inside a
   * shared folder or shared on their own stay where they are (their recipients would silently lose them).
   */
  @Post("items/:id/relocate")
  @HttpCode(200)
  async relocate(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(relocateItemSchema)) body: RelocateItemRequest, @Req() req: AuthedRequest) {
    const userId = req.session.userId;
    const item = await this.prisma.item.findUnique({ where: { id } });
    if (!item || item.deletedAt) throw notFound();
    if (body.vaultId === item.vaultId) throw new ConflictException({ code: "SAME_VAULT", message: "The item is already in that vault" });
    await this.access.require(userId, item.vaultId, "item.delete", { folderId: item.folderId, itemId: id });
    await this.access.require(userId, body.vaultId, "item.create", { folderId: body.folderId });
    await this.assertFolder(body.vaultId, body.folderId);
    await assertVaultTemplate(this.prisma, body.vaultId, body.templateId);
    const [from, to] = await Promise.all([this.scopes.load(item.vaultId), this.scopes.load(body.vaultId)]);
    if (from.itemScope(item.folderId, id) || to.folderScope(body.folderId)) throw scopeBoundary();
    const kid = to.kidFor(null);
    if (body.keyVersion !== to.vaultKeyVersion) throw new ConflictException({ code: "KEY_VERSION_STALE", message: "The vault key was rotated; reload and retry" });
    for (const ct of [body.wrappedDek, ...body.versions.map((v) => v.wrappedDek), ...body.attachments.map((a) => a.wrappedKey)]) {
      if (kidOf(unb64(ct)) !== kid) throw wrongKey();
    }

    const moved = await this.prisma.$transaction(
      async (tx) => {
        // Both vaults are locked (always in the same order, so two moves cannot deadlock).
        const [a, b] = [item.vaultId, body.vaultId].sort();
        await nextSeq(tx, a!);
        await nextSeq(tx, b!);
        const now = await tx.item.findFirst({ where: { id, vaultId: item.vaultId, revision: body.baseRevision, deletedAt: null } });
        if (!now) throw new ConflictException({ code: "REVISION_CONFLICT", message: "The item changed since you loaded it" });
        const [versions, attachments] = await Promise.all([
          tx.itemVersion.findMany({ where: { itemId: id, vaultId: item.vaultId }, select: { id: true } }),
          tx.attachment.findMany({ where: { itemId: id, vaultId: item.vaultId, deletedAt: null }, select: { id: true } }),
        ]);
        const same = (live: { id: string }[], sent: { id: string }[]) => live.length === sent.length && new Set(sent.map((x) => x.id)).size === sent.length && live.every((l) => sent.some((x) => x.id === l.id));
        if (!same(versions, body.versions) || !same(attachments, body.attachments)) {
          throw new ConflictException({ code: "SCOPE_CHANGED", message: "The item's history or files changed; reload and try again" });
        }
        // Clients load a vault from the start, so the row simply changes vault (keeping its id, payload and revision).
        const dstSeq = await nextSeq(tx, body.vaultId);
        await tx.grant.deleteMany({ where: { scopeType: "item", scopeId: id } });
        for (const v of body.versions) await tx.itemVersion.update({ where: { id: v.id }, data: { vaultId: body.vaultId, wrappedDek: unb64(v.wrappedDek), keyVersion: body.keyVersion, folderId: null } });
        for (const x of body.attachments) await tx.attachment.update({ where: { id: x.id }, data: { vaultId: body.vaultId, wrappedKey: unb64(x.wrappedKey), keyVersion: body.keyVersion } });
        await tx.attachment.deleteMany({ where: { itemId: id, vaultId: item.vaultId } }); // removed files waiting to be erased
        const created = await tx.item.update({
          where: { id },
          data: { vaultId: body.vaultId, folderId: body.folderId, templateId: body.templateId, wrappedDek: unb64(body.wrappedDek), keyVersion: body.keyVersion, seq: dstSeq },
        });
        await this.audit.append(
          { actorId: userId, action: "item.relocate", resource: `item:${id}`, outcome: "success", ip: req.ip, detail: { from: item.vaultId, to: body.vaultId, versions: versions.length, attachments: attachments.length } },
          tx,
        );
        return created;
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    return itemDto(moved);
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
      const prev = await tx.item.findFirst({ where: { id, revision: body.baseRevision, deletedAt: null } });
      if (!prev) return null;
      // Recycle bin: the ciphertext moves to a DELETE version (restorable), the row becomes a tombstone for sync.
      // The revision stays as it is so the stored ciphertext remains valid if the item is restored.
      await tx.itemVersion.create({
        data: { itemId: id, vaultId: prev.vaultId, revision: prev.revision, keyVersion: prev.keyVersion, wrappedDek: prev.wrappedDek, payloadCt: prev.payloadCt, folderId: prev.folderId, reason: "DELETE", createdBy: userId },
      });
      await tx.item.update({
        where: { id },
        data: { deletedAt: new Date(), binned: true, deletedBy: userId, wrappedDek: Buffer.alloc(0), payloadCt: Buffer.alloc(0), seq },
      });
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
        await this.scopes.assertFolderKey(vaultId, body.id, body.parentId, unb64(body.nameCt), tx);
        // Likewise an id taken by an item (in any vault) is taken for folders.
        if (await tx.item.findUnique({ where: { id: body.id }, select: { id: true } })) throw idTaken();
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
    if (body.parentId !== undefined && body.parentId !== folder.parentId) await this.scopes.assertFolderMove(folder.vaultId, id, folder.parentId, body.parentId);

    const result = await this.prisma.$transaction(async (tx) => {
      const seq = await nextSeq(tx, folder.vaultId);
      await this.scopes.assertFolderKey(folder.vaultId, id, body.parentId !== undefined ? body.parentId : folder.parentId, unb64(body.nameCt), tx);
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
    @Body(new ZodPipe(deleteFolderSchema)) body: DeleteFolderRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    const folder = await this.prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.deletedAt) throw notFound();
    await this.access.require(userId, folder.vaultId, "folder.delete", { folderId: id });

    const { folderIds, itemRows } = await this.subtree(folder.vaultId, id);
    const nonEmpty = itemRows.length > 0 || folderIds.length > 1;
    if (nonEmpty && !body.withContents) throw new ConflictException({ code: "FOLDER_NOT_EMPTY", message: "Folder is not empty" });
    if (nonEmpty) {
      for (const i of itemRows) await this.access.require(userId, folder.vaultId, "item.delete", { folderId: i.folderId, itemId: i.id });
    }

    const result = await this.prisma.$transaction(
      async (tx) => {
        let seq = await nextSeq(tx, folder.vaultId);
        const check = await tx.folder.findFirst({ where: { id, revision: body.baseRevision, deletedAt: null } });
        if (!check) return null;
        // Everything is read again under the vault lock, so what is binned is exactly what is in the folder now.
        const now = await this.subtree(folder.vaultId, id, tx);
        if ((now.itemRows.length > 0 || now.folderIds.length > 1) && !body.withContents) {
          throw new ConflictException({ code: "FOLDER_NOT_EMPTY", message: "Folder is not empty" });
        }
        const batchId = randomUUID();
        const when = new Date();
        for (const row of now.itemRows) {
          const full = await tx.item.findUniqueOrThrow({ where: { id: row.id } });
          await tx.itemVersion.create({
            data: { itemId: full.id, vaultId: full.vaultId, revision: full.revision, keyVersion: full.keyVersion, wrappedDek: full.wrappedDek, payloadCt: full.payloadCt, folderId: full.folderId, reason: "DELETE", batchId, createdBy: userId },
          });
          seq = await nextSeq(tx, folder.vaultId);
          await tx.item.update({ where: { id: full.id }, data: { deletedAt: when, binned: true, deleteBatchId: batchId, deletedBy: userId, wrappedDek: Buffer.alloc(0), payloadCt: Buffer.alloc(0), seq } });
        }
        for (const fid of now.folderIds) {
          seq = await nextSeq(tx, folder.vaultId);
          // The encrypted name stays (and so does the revision it was sealed under) until the bin is emptied.
          await tx.folder.update({ where: { id: fid }, data: { deletedAt: when, binned: true, deleteBatchId: batchId, deletedBy: userId, seq } });
        }
        await this.audit.append(
          { actorId: userId, action: "folder.delete", resource: `folder:${id}`, outcome: "success", ip: req.ip, detail: { items: now.itemRows.length, folders: now.folderIds.length - 1 } },
          tx,
        );
        return tx.folder.findUniqueOrThrow({ where: { id } });
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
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

  /** The folder, every live folder below it, and every live item in any of them. */
  private async subtree(vaultId: string, rootId: string, db: Prisma.TransactionClient | PrismaService = this.prisma) {
    const folderIds = [rootId];
    for (let i = 0; i < folderIds.length && folderIds.length < 5000; i++) {
      const kids = await db.folder.findMany({ where: { vaultId, parentId: folderIds[i]!, deletedAt: null }, select: { id: true } });
      for (const k of kids) if (!folderIds.includes(k.id)) folderIds.push(k.id);
    }
    const itemRows = await db.item.findMany({ where: { vaultId, folderId: { in: folderIds }, deletedAt: null }, select: { id: true, folderId: true } });
    return { folderIds, itemRows };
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
