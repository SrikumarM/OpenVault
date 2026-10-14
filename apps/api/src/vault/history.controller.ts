import { Body, ConflictException, Controller, Delete, Get, HttpCode, Inject, NotFoundException, Param, Post, Req, UseGuards } from "@nestjs/common";
import { idSchema, restoreFolderSchema, restoreItemSchema, type RestoreFolderRequest, type RestoreItemRequest } from "@pm/validation";
import { Prisma, type ItemVersion } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { nextSeq } from "./items.controller";
import { b64, itemDto } from "./mappers";
import { ScopeService, kidOf, scopeKid } from "./scopes.service";
import { TrashService } from "./trash.service";
import { SettingsService } from "../settings/settings.service";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const sharedAbove = () => new ConflictException({ code: "SCOPE_MISMATCH", message: "Restore the shared folder it was in first" });

const versionDto = (v: ItemVersion) => ({
  id: v.id,
  itemId: v.itemId,
  revision: v.revision,
  keyVersion: v.keyVersion,
  wrappedDek: b64(v.wrappedDek),
  payloadCt: b64(v.payloadCt),
  createdAt: v.createdAt.toISOString(),
  createdBy: v.createdBy,
});

/**
 * Item history and the recycle bin. Everything the server returns here is ciphertext, exactly like the live item:
 * the browser decrypts old versions and bin contents with the vault key, and "restore" puts the stored ciphertext back.
 */
@Controller()
@UseGuards(SessionGuard)
export class HistoryController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly trash: TrashService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly settings: SettingsService,
    private readonly scopes: ScopeService,
  ) {}

  // ---- history ----

  @Get("items/:id/versions")
  async versions(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    const item = await this.prisma.item.findUnique({ where: { id } });
    if (!item || item.deletedAt) throw notFound();
    await this.access.require(req.session.userId, item.vaultId, "item.history_read", { folderId: item.folderId, itemId: id });
    const rows = await this.prisma.itemVersion.findMany({ where: { itemId: id, reason: "UPDATE" }, orderBy: { revision: "desc" } });
    return { max: (await this.settings.get<number>("retention.item_history")), versions: rows.map(versionDto) };
  }

  @Delete("items/:id/versions")
  @HttpCode(200)
  async clearHistory(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    const item = await this.prisma.item.findUnique({ where: { id } });
    if (!item || item.deletedAt) throw notFound();
    await this.access.require(req.session.userId, item.vaultId, "item.delete", { folderId: item.folderId, itemId: id });
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.itemVersion.deleteMany({ where: { itemId: id, reason: "UPDATE" } });
      await this.audit.append({ actorId: req.session.userId, action: "item.history_clear", resource: `item:${id}`, outcome: "success", ip: req.ip, detail: { removed: count } }, tx);
      return { removed: count };
    });
  }

  /** Removes one earlier version (like deleting a single history entry in KeePass). */
  @Delete("items/:id/versions/:versionId")
  @HttpCode(200)
  async deleteVersion(@Param("id", new ZodPipe(idSchema)) id: string, @Param("versionId", new ZodPipe(idSchema)) versionId: string, @Req() req: AuthedRequest) {
    const item = await this.prisma.item.findUnique({ where: { id } });
    if (!item || item.deletedAt) throw notFound();
    await this.access.require(req.session.userId, item.vaultId, "item.delete", { folderId: item.folderId, itemId: id });
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.itemVersion.deleteMany({ where: { id: versionId, itemId: id, reason: "UPDATE" } });
      if (!count) throw notFound();
      await this.audit.append({ actorId: req.session.userId, action: "item.version_delete", resource: `item:${id}`, outcome: "success", ip: req.ip }, tx);
      return { removed: count };
    });
  }

  // ---- recycle bin ----

  @Get("vaults/:vaultId/trash")
  async list(@Param("vaultId", new ZodPipe(idSchema)) vaultId: string, @Req() req: AuthedRequest) {
    await this.access.require(req.session.userId, vaultId, "item.restore");
    const items = await this.prisma.item.findMany({ where: { vaultId, binned: true }, orderBy: { deletedAt: "desc" }, take: 1000 });
    const versions = await this.prisma.itemVersion.findMany({ where: { vaultId, reason: "DELETE", itemId: { in: items.map((i) => i.id) } }, orderBy: { createdAt: "desc" } });
    const latest = new Map<string, ItemVersion>();
    for (const v of versions) if (!latest.has(v.itemId)) latest.set(v.itemId, v);
    const folders = await this.prisma.folder.findMany({ where: { vaultId, binned: true }, orderBy: { deletedAt: "desc" }, take: 1000 });

    const who = new Set([...items.map((i) => i.deletedBy), ...folders.map((f) => f.deletedBy)].filter((x): x is string => !!x));
    const users = await this.prisma.user.findMany({ where: { id: { in: [...who] } }, select: { id: true, email: true } });
    const email = new Map(users.map((u) => [u.id, u.email]));
    return {
      retentionDays: (await this.settings.get<number>("retention.trash_days")),
      items: items.flatMap((i) => {
        const v = latest.get(i.id);
        if (!v) return [];
        return [
          {
            id: i.id,
            type: i.type,
            templateId: i.templateId,
            revision: v.revision,
            keyVersion: v.keyVersion,
            wrappedDek: b64(v.wrappedDek),
            payloadCt: b64(v.payloadCt),
            folderId: v.folderId,
            batchId: i.deleteBatchId,
            deletedAt: i.deletedAt!.toISOString(),
            deletedBy: i.deletedBy ? (email.get(i.deletedBy) ?? null) : null,
          },
        ];
      }),
      folders: folders.map((f) => ({
        id: f.id,
        parentId: f.parentId,
        revision: f.revision,
        nameCt: b64(f.nameCt),
        batchId: f.deleteBatchId,
        deletedAt: f.deletedAt!.toISOString(),
        deletedBy: f.deletedBy ? (email.get(f.deletedBy) ?? null) : null,
      })),
    };
  }

  /** Puts the item back exactly as it was deleted (same ciphertext, same revision). */
  @Post("items/:id/restore")
  @HttpCode(200)
  async restoreItem(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(restoreItemSchema)) body: RestoreItemRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    const item = await this.prisma.item.findUnique({ where: { id } });
    if (!item || !item.binned) throw notFound();
    await this.access.require(userId, item.vaultId, "item.restore", { itemId: id });
    if (body.folderId) await this.access.require(userId, item.vaultId, "item.restore", { folderId: body.folderId });
    // Bringing folders back is a vault-wide restore, like restoring a folder.
    if (body.withFolders) await this.access.require(userId, item.vaultId, "item.restore");

    let folders = 0;
    const restored = await this.prisma.$transaction(async (tx) => {
      const row = await tx.item.findFirst({ where: { id, binned: true } });
      const v = await tx.itemVersion.findFirst({ where: { itemId: id, reason: "DELETE" }, orderBy: { createdAt: "desc" } });
      if (!row || !v) throw notFound();
      if (body.withFolders && v.folderId) folders = await this.restoreAncestors(tx, item.vaultId, v.folderId, userId, req.ip, "item");
      const seq = await nextSeq(tx, item.vaultId);
      const folderLive = async (fid: string) => !!(await tx.folder.findFirst({ where: { id: fid, vaultId: item.vaultId, deletedAt: null }, select: { id: true } }));
      let dest: string | null;
      if (body.folderId !== undefined) {
        dest = body.folderId;
        if (dest && !(await folderLive(dest))) throw new NotFoundException({ code: "FOLDER_NOT_FOUND", message: "Folder not found" });
      } else {
        dest = v.folderId && (await folderLive(v.folderId)) ? v.folderId : null; // the folder may be gone or still in the bin
      }
      // The stored ciphertext keeps the key it was deleted under; it can only come back where that key still applies.
      const vs = await this.scopes.load(item.vaultId, tx);
      const want = vs.itemScope(dest, id);
      const got = kidOf(v.wrappedDek);
      const mismatch = () => new ConflictException({ code: "SCOPE_MISMATCH", message: "This item was shared differently where it came from; restore it into the same shared folder" });
      if (want ? got !== scopeKid(want) : !!got?.startsWith("sk:")) throw mismatch();
      // An item shared on its own keeps its key wrapped under the key of where it was: the destination must have that key.
      const own = vs.byScopeId.get(id);
      if (own && own.scopeType === "ITEM" && kidOf(own.parentWrap) !== vs.kidFor(vs.folderScope(dest))) throw mismatch();
      await tx.item.update({
        where: { id },
        data: { wrappedDek: v.wrappedDek, payloadCt: v.payloadCt, keyVersion: v.keyVersion, revision: v.revision, folderId: dest, deletedAt: null, binned: false, deleteBatchId: null, deletedBy: null, seq },
      });
      await tx.itemVersion.deleteMany({ where: { itemId: id, reason: "DELETE" } });
      await this.audit.append({ actorId: userId, action: "item.restore", resource: `item:${id}`, outcome: "success", ip: req.ip, ...(folders ? { detail: { folders } } : {}) }, tx);
      return tx.item.findUniqueOrThrow({ where: { id } });
    });
    return { ...itemDto(restored), restoredFolders: folders };
  }

  /**
   * Brings back the folders above (and including) `folderId` that are in the bin, top-most first, so something deleted
   * from them can go back where it was. Only those folders: whatever else was deleted together with them stays in the
   * bin (and goes back in place when restored later, its folder being live again). A folder whose parent was erased for
   * good comes back at the top level, unless a shared folder above it is gone too (then its key no longer applies).
   */
  private async restoreAncestors(tx: Prisma.TransactionClient, vaultId: string, folderId: string, userId: string, ip: string | undefined, why: "item" | "folder"): Promise<number> {
    const chain: { id: string; parentId: string | null }[] = [];
    let erasedAbove = false;
    for (let f: string | null = folderId, i = 0; f && i < 64; i++) {
      const row: { id: string; parentId: string | null; binned: boolean; deletedAt: Date | null } | null = await tx.folder.findFirst({
        where: { id: f, vaultId },
        select: { id: true, parentId: true, binned: true, deletedAt: true },
      });
      if (!row || !row.deletedAt) break; // live (or unknown): the chain stops here
      if (!row.binned) {
        erasedAbove = true; // erased for good: what is below comes back at the top level
        break;
      }
      chain.push({ id: row.id, parentId: row.parentId });
      f = row.parentId;
    }
    if (!chain.length) return 0;
    const top = chain[chain.length - 1]!;
    if (erasedAbove && (await this.scopes.load(vaultId, tx)).folderScope(top.parentId)) throw sharedAbove();
    for (const f of [...chain].reverse()) {
      const seq = await nextSeq(tx, vaultId);
      await tx.folder.update({
        where: { id: f.id },
        data: { deletedAt: null, binned: false, deleteBatchId: null, deletedBy: null, seq, ...(f === top && erasedAbove ? { parentId: null } : {}) },
      });
      await this.audit.append({ actorId: userId, action: "folder.restore", resource: `folder:${f.id}`, outcome: "success", ip, detail: { with: why, items: 0, folders: 0 } }, tx);
    }
    return chain.length;
  }

  /** Restores a folder with everything that was deleted together with it. */
  @Post("folders/:id/restore")
  @HttpCode(200)
  async restoreFolder(@Param("id", new ZodPipe(idSchema)) id: string, @Body() raw: unknown, @Req() req: AuthedRequest) {
    const body = new ZodPipe(restoreFolderSchema).transform(raw ?? {}) as RestoreFolderRequest;
    const userId = req.session.userId;
    const folder = await this.prisma.folder.findUnique({ where: { id } });
    if (!folder || !folder.binned) throw notFound();
    await this.access.require(userId, folder.vaultId, "item.restore");

    return this.prisma.$transaction(
      async (tx) => {
        // Its parents first, when asked: then it goes back where it was instead of to the top level.
        const parents = body.withFolders && folder.parentId ? await this.restoreAncestors(tx, folder.vaultId, folder.parentId, userId, req.ip, "folder") : 0;
        let seq = await nextSeq(tx, folder.vaultId);
        const { folderIds, itemIds } = await this.batchOf(tx, folder.vaultId, id, folder.deleteBatchId);
        const parentLive = folder.parentId ? !!(await tx.folder.findFirst({ where: { id: folder.parentId, vaultId: folder.vaultId, deletedAt: null }, select: { id: true } })) : true;
        if (!parentLive && (await this.scopes.load(folder.vaultId, tx)).folderScope(folder.parentId)) throw sharedAbove();
        for (const fid of folderIds) {
          seq = await nextSeq(tx, folder.vaultId);
          await tx.folder.update({
            where: { id: fid },
            data: { deletedAt: null, binned: false, deleteBatchId: null, deletedBy: null, seq, ...(fid === id && !parentLive ? { parentId: null } : {}) },
          });
        }
        for (const iid of itemIds) {
          const v = await tx.itemVersion.findFirst({ where: { itemId: iid, reason: "DELETE" }, orderBy: { createdAt: "desc" } });
          if (!v) continue;
          seq = await nextSeq(tx, folder.vaultId);
          await tx.item.update({
            where: { id: iid },
            data: { wrappedDek: v.wrappedDek, payloadCt: v.payloadCt, keyVersion: v.keyVersion, revision: v.revision, deletedAt: null, binned: false, deleteBatchId: null, deletedBy: null, seq },
          });
          await tx.itemVersion.deleteMany({ where: { itemId: iid, reason: "DELETE" } });
        }
        await this.audit.append(
          { actorId: userId, action: "folder.restore", resource: `folder:${id}`, outcome: "success", ip: req.ip, detail: { items: itemIds.length, folders: folderIds.length - 1 } },
          tx,
        );
        return { restoredItems: itemIds.length, restoredFolders: folderIds.length + parents };
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
  }

  @Delete("items/:id/purge")
  @HttpCode(200)
  async purgeItem(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    const item = await this.prisma.item.findUnique({ where: { id } });
    if (!item || !item.binned) throw notFound();
    await this.access.require(req.session.userId, item.vaultId, "item.purge");
    return this.prisma.$transaction(async (tx) => {
      await this.trash.purgeItems(tx, [id]);
      await this.audit.append({ actorId: req.session.userId, action: "item.purge", resource: `item:${id}`, outcome: "success", ip: req.ip }, tx);
      return { purged: 1 };
    });
  }

  @Delete("folders/:id/purge")
  @HttpCode(200)
  async purgeFolder(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    const folder = await this.prisma.folder.findUnique({ where: { id } });
    if (!folder || !folder.binned) throw notFound();
    await this.access.require(req.session.userId, folder.vaultId, "item.purge");
    return this.prisma.$transaction(async (tx) => {
      const { folderIds, itemIds } = await this.batchOf(tx, folder.vaultId, id, folder.deleteBatchId);
      await this.trash.purgeItems(tx, itemIds);
      await this.trash.purgeFolders(tx, folderIds);
      await this.audit.append(
        { actorId: req.session.userId, action: "folder.purge", resource: `folder:${id}`, outcome: "success", ip: req.ip, detail: { items: itemIds.length, folders: folderIds.length } },
        tx,
      );
      return { purged: itemIds.length + folderIds.length };
    });
  }

  @Delete("vaults/:vaultId/trash")
  @HttpCode(200)
  async emptyBin(@Param("vaultId", new ZodPipe(idSchema)) vaultId: string, @Req() req: AuthedRequest) {
    await this.access.require(req.session.userId, vaultId, "item.purge");
    return this.prisma.$transaction(async (tx) => {
      const r = await this.trash.purgeVault(tx, vaultId);
      await this.audit.append({ actorId: req.session.userId, action: "trash.empty", resource: `vault:${vaultId}`, outcome: "success", ip: req.ip, detail: r }, tx);
      return { purged: r.items + r.folders };
    });
  }

  // ---- key rotation needs to re-wrap what the bin and history hold ----

  /** What a key rotation must also cover besides the live items: history/bin rows and binned folder names. */
  @Get("vaults/:vaultId/rotation-extras")
  async rotationExtras(@Param("vaultId", new ZodPipe(idSchema)) vaultId: string, @Req() req: AuthedRequest) {
    await this.access.require(req.session.userId, vaultId, "sharing.revoke");
    const [versions, folders] = await Promise.all([
      this.prisma.itemVersion.findMany({ where: { vaultId }, select: { id: true, itemId: true, revision: true, keyVersion: true, wrappedDek: true } }),
      this.prisma.folder.findMany({ where: { vaultId, binned: true }, select: { id: true, revision: true, nameCt: true } }),
    ]);
    return {
      versions: versions.map((v) => ({ id: v.id, itemId: v.itemId, revision: v.revision, keyVersion: v.keyVersion, wrappedDek: b64(v.wrappedDek) })),
      binnedFolders: folders.map((f) => ({ id: f.id, revision: f.revision, nameCt: b64(f.nameCt) })),
    };
  }

  /** The folder, binned folders below it from the same deletion, and the binned items in them. */
  private async batchOf(tx: Prisma.TransactionClient, vaultId: string, rootId: string, batchId: string | null) {
    const folderIds = [rootId];
    for (let i = 0; i < folderIds.length && folderIds.length < 5000; i++) {
      const kids = await tx.folder.findMany({ where: { vaultId, parentId: folderIds[i]!, binned: true, deleteBatchId: batchId }, select: { id: true } });
      for (const k of kids) if (!folderIds.includes(k.id)) folderIds.push(k.id);
    }
    const items = await tx.item.findMany({ where: { vaultId, binned: true, deleteBatchId: batchId, folderId: { in: folderIds } }, select: { id: true } });
    return { folderIds, itemIds: items.map((i) => i.id) };
  }
}
