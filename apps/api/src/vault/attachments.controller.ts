import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  StreamableFile,
  Req,
  UseGuards,
} from "@nestjs/common";
import { createAttachmentSchema, idSchema, MAX_ATTACHMENTS_PER_ITEM, MAX_ATTACHMENT_BYTES, type CreateAttachmentRequest } from "@pm/validation";
import { Prisma, type Attachment } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { b64, unb64 } from "./mappers";
import { ScopeService, kidOf, scopeKid, wrongKey } from "./scopes.service";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

const dto = (a: Attachment) => ({
  id: a.id,
  itemId: a.itemId,
  metaCt: b64(a.metaCt),
  wrappedKey: b64(a.wrappedKey),
  keyVersion: a.keyVersion,
  size: a.size,
  uploaded: a.content !== null,
  createdAt: a.createdAt.toISOString(),
});

/**
 * Encrypted files. The server holds ciphertext and an opaque wrapped key; names and types are encrypted too.
 * Two steps: register the metadata, then PUT the encrypted bytes.
 */
@Controller()
@UseGuards(SessionGuard)
export class AttachmentsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly scopes: ScopeService,
  ) {}

  private async liveItem(itemId: string) {
    const item = await this.prisma.item.findUnique({ where: { id: itemId } });
    if (!item || item.deletedAt) throw notFound();
    return item;
  }

  private async liveAttachment(id: string) {
    const a = await this.prisma.attachment.findUnique({ where: { id } });
    if (!a || a.deletedAt) throw notFound();
    await this.liveItem(a.itemId); // files of an item in the recycle bin are not reachable
    return a;
  }

  /** Every live attachment of a vault. Needed by the client to re-wrap attachment keys when the vault key rotates. */
  @Get("vaults/:vaultId/attachments")
  async listForVault(@Param("vaultId", new ZodPipe(idSchema)) vaultId: string, @Req() req: AuthedRequest) {
    await this.access.require(req.session.userId, vaultId, "sharing.revoke");
    const rows = await this.prisma.attachment.findMany({ where: { vaultId, deletedAt: null }, orderBy: { createdAt: "asc" } });
    return { attachments: rows.map(dto) };
  }

  @Get("items/:itemId/attachments")
  async list(@Param("itemId", new ZodPipe(idSchema)) itemId: string, @Req() req: AuthedRequest) {
    const item = await this.liveItem(itemId);
    await this.access.require(req.session.userId, item.vaultId, "item.read", { folderId: item.folderId, itemId });
    const rows = await this.prisma.attachment.findMany({ where: { itemId, deletedAt: null }, orderBy: { createdAt: "asc" } });
    return { attachments: rows.map(dto) };
  }

  @Post("items/:itemId/attachments")
  async create(
    @Param("itemId", new ZodPipe(idSchema)) itemId: string,
    @Body(new ZodPipe(createAttachmentSchema)) body: CreateAttachmentRequest,
    @Req() req: AuthedRequest,
  ) {
    const item = await this.liveItem(itemId);
    await this.access.require(req.session.userId, item.vaultId, "item.update", { folderId: item.folderId, itemId });
    // The file key is wrapped like its item: by the shared folder or item's key, or by the current vault key.
    const scope = (await this.scopes.load(item.vaultId)).itemScope(item.folderId, itemId);
    if (scope) {
      if (body.keyVersion !== scope.keyVersion || kidOf(unb64(body.wrappedKey)) !== scopeKid(scope)) throw wrongKey();
    } else {
      const keys = await this.prisma.keyEnvelope.aggregate({ where: { vaultId: item.vaultId }, _max: { keyVersion: true } });
      if (body.keyVersion !== keys._max.keyVersion) {
        throw new ConflictException({ code: "KEY_VERSION_STALE", message: "The vault key was rotated; reload and retry" });
      }
      if (kidOf(unb64(body.wrappedKey))?.startsWith("sk:")) throw wrongKey();
    }
    const count = await this.prisma.attachment.count({ where: { itemId, deletedAt: null } });
    if (count >= MAX_ATTACHMENTS_PER_ITEM) throw new BadRequestException({ code: "TOO_MANY_ATTACHMENTS", message: "Attachment limit reached for this item" });
    try {
      const a = await this.prisma.attachment.create({
        data: { id: body.id, itemId, vaultId: item.vaultId, metaCt: unb64(body.metaCt), wrappedKey: unb64(body.wrappedKey), keyVersion: body.keyVersion, size: body.size, createdBy: req.session.userId },
      });
      return dto(a);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new ConflictException({ code: "ID_TAKEN", message: "Identifier already in use" });
      }
      throw e;
    }
  }

  /** Raw encrypted bytes (application/octet-stream). The size must match what was registered. */
  @Put("attachments/:id/content")
  @HttpCode(204)
  async upload(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    const a = await this.liveAttachment(id);
    const item = await this.liveItem(a.itemId);
    await this.access.require(req.session.userId, a.vaultId, "item.update", { folderId: item.folderId, itemId: a.itemId });
    const body: unknown = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      throw new BadRequestException({ code: "INVALID_CONTENT", message: "Send the encrypted file as application/octet-stream" });
    }
    if (body.length !== a.size || body.length > MAX_ATTACHMENT_BYTES + 64) {
      throw new BadRequestException({ code: "SIZE_MISMATCH", message: "Content size does not match the registered size" });
    }
    if (a.content !== null) throw new ConflictException({ code: "ALREADY_UPLOADED", message: "Content was already uploaded" });
    await this.prisma.$transaction(async (tx) => {
      await tx.attachment.update({ where: { id }, data: { content: body } });
      await this.audit.append({ actorId: req.session.userId, action: "attachment.upload", resource: `attachment:${id}`, outcome: "success", ip: req.ip, detail: { size: a.size } }, tx);
    });
  }

  @Get("attachments/:id/content")
  @Header("Content-Type", "application/octet-stream")
  @Header("Cache-Control", "no-store")
  async download(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<StreamableFile> {
    const a = await this.liveAttachment(id);
    const item = await this.liveItem(a.itemId);
    await this.access.require(req.session.userId, a.vaultId, "item.read", { folderId: item.folderId, itemId: a.itemId });
    if (!a.content) throw notFound();
    await this.audit.append({ actorId: req.session.userId, action: "attachment.download", resource: `attachment:${id}`, outcome: "success", ip: req.ip });
    return new StreamableFile(Buffer.from(a.content));
  }

  @Delete("attachments/:id")
  @HttpCode(204)
  async remove(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    const a = await this.liveAttachment(id);
    const item = await this.liveItem(a.itemId);
    await this.access.require(req.session.userId, a.vaultId, "item.update", { folderId: item.folderId, itemId: a.itemId });
    await this.prisma.$transaction(async (tx) => {
      await tx.attachment.update({ where: { id }, data: { deletedAt: new Date(), content: null } });
      await this.audit.append({ actorId: req.session.userId, action: "attachment.delete", resource: `attachment:${id}`, outcome: "success", ip: req.ip }, tx);
    });
  }
}
