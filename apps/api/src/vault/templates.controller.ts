import { Body, ConflictException, Controller, Delete, HttpCode, NotFoundException, Param, Post, Put, Req, UseGuards } from "@nestjs/common";
import {
  assignTemplateSchema,
  createTemplateSchema,
  deleteSchema,
  idSchema,
  updateTemplateSchema,
  type AssignTemplateRequest,
  type CreateTemplateRequest,
  type DeleteRequest,
  type UpdateTemplateRequest,
} from "@pm/validation";
import { Prisma, type Template } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { nextSeq } from "./items.controller";
import { templateDto, unb64 } from "./mappers";
import { existing, subtreeFolderIds, templateInUse, templateLocked } from "./template-rules";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

/**
 * Item templates. The server stores the encrypted definition and enforces the rules it can see without reading it:
 * a template can be edited or deleted only while no item refers to it, and the template of a vault or folder can
 * be changed only while that vault or subtree holds no items.
 */
@Controller()
@UseGuards(SessionGuard)
export class TemplatesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  @Post("vaults/:vaultId/templates")
  async create(
    @Param("vaultId", new ZodPipe(idSchema)) vaultId: string,
    @Body(new ZodPipe(createTemplateSchema)) body: CreateTemplateRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    await this.access.require(userId, vaultId, "template.manage");
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const seq = await nextSeq(tx, vaultId);
        const t = await tx.template.create({ data: { id: body.id, vaultId, definitionCt: unb64(body.definitionCt), revision: 1, seq } });
        await this.audit.append({ actorId: userId, action: "template.create", resource: `template:${t.id}`, outcome: "success", ip: req.ip }, tx);
        return t;
      });
      return templateDto(created);
    } catch (e) {
      if (isUnique(e)) throw new ConflictException({ code: "ID_TAKEN", message: "Identifier already in use" });
      throw e;
    }
  }

  @Put("templates/:id")
  async update(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(updateTemplateSchema)) body: UpdateTemplateRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    const t = await this.prisma.template.findUnique({ where: { id } });
    if (!t || t.deletedAt) throw notFound();
    await this.access.require(userId, t.vaultId, "template.manage");

    const result = await this.prisma.$transaction(async (tx) => {
      const seq = await nextSeq(tx, t.vaultId);
      if ((await tx.item.count({ where: { templateId: id } })) > 0) throw templateInUse();
      const { count } = await tx.template.updateMany({
        where: { id, revision: body.baseRevision, deletedAt: null },
        data: { definitionCt: unb64(body.definitionCt), revision: { increment: 1 }, seq },
      });
      if (count !== 1) return null;
      await this.audit.append({ actorId: userId, action: "template.update", resource: `template:${id}`, outcome: "success", ip: req.ip }, tx);
      return tx.template.findUniqueOrThrow({ where: { id } });
    });
    return this.orConflict(result, id);
  }

  @Delete("templates/:id")
  @HttpCode(200)
  async remove(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(deleteSchema)) body: DeleteRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    const t = await this.prisma.template.findUnique({ where: { id } });
    if (!t || t.deletedAt) throw notFound();
    await this.access.require(userId, t.vaultId, "template.manage");

    const result = await this.prisma.$transaction(async (tx) => {
      let seq = await nextSeq(tx, t.vaultId);
      if ((await tx.item.count({ where: { templateId: id } })) > 0) throw templateInUse();
      const { count } = await tx.template.updateMany({
        where: { id, revision: body.baseRevision, deletedAt: null },
        data: { deletedAt: new Date(), definitionCt: Buffer.alloc(0), revision: { increment: 1 }, seq },
      });
      if (count !== 1) return null;
      // Whatever pointed at it falls back to the next template up (or none).
      await tx.vault.updateMany({ where: { id: t.vaultId, templateId: id }, data: { templateId: null } });
      const folders = await tx.folder.findMany({ where: { vaultId: t.vaultId, templateId: id }, select: { id: true } });
      for (const f of folders) {
        seq = await nextSeq(tx, t.vaultId);
        await tx.folder.update({ where: { id: f.id }, data: { templateId: null, seq } });
      }
      await this.audit.append({ actorId: userId, action: "template.delete", resource: `template:${id}`, outcome: "success", ip: req.ip }, tx);
      return tx.template.findUniqueOrThrow({ where: { id } });
    });
    return this.orConflict(result, id);
  }

  /** Sets (or clears) the template used by items that are not in a folder with its own. Only an empty vault may change it. */
  @Put("vaults/:vaultId/template")
  @HttpCode(200)
  async assignToVault(
    @Param("vaultId", new ZodPipe(idSchema)) vaultId: string,
    @Body(new ZodPipe(assignTemplateSchema)) body: AssignTemplateRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    await this.access.require(userId, vaultId, "template.manage");
    await this.prisma.$transaction(async (tx) => {
      await nextSeq(tx, vaultId);
      await this.assertLiveTemplate(tx, vaultId, body.templateId);
      if ((await tx.item.count({ where: existing({ vaultId }) })) > 0) throw templateLocked("vault");
      await tx.vault.update({ where: { id: vaultId }, data: { templateId: body.templateId } });
      await this.audit.append({ actorId: userId, action: "template.assign", resource: `vault:${vaultId}`, outcome: "success", ip: req.ip, detail: { templateId: body.templateId } }, tx);
    });
    return { templateId: body.templateId };
  }

  /** Same for a folder: only while the folder and everything below it hold no items. */
  @Put("folders/:id/template")
  @HttpCode(200)
  async assignToFolder(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(assignTemplateSchema)) body: AssignTemplateRequest,
    @Req() req: AuthedRequest,
  ) {
    const userId = req.session.userId;
    const folder = await this.prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.deletedAt) throw notFound();
    await this.access.require(userId, folder.vaultId, "template.manage", { folderId: id });
    const updated = await this.prisma.$transaction(async (tx) => {
      const seq = await nextSeq(tx, folder.vaultId);
      await this.assertLiveTemplate(tx, folder.vaultId, body.templateId);
      const ids = await subtreeFolderIds(tx, folder.vaultId, id);
      if ((await tx.item.count({ where: existing({ vaultId: folder.vaultId, folderId: { in: ids } }) })) > 0) throw templateLocked("folder");
      // The revision is left alone: it is part of what the encrypted folder name is bound to.
      const f = await tx.folder.update({ where: { id }, data: { templateId: body.templateId, seq } });
      await this.audit.append({ actorId: userId, action: "template.assign", resource: `folder:${id}`, outcome: "success", ip: req.ip, detail: { templateId: body.templateId } }, tx);
      return f;
    });
    return { templateId: updated.templateId };
  }

  private async assertLiveTemplate(tx: Prisma.TransactionClient, vaultId: string, templateId: string | null) {
    if (!templateId) return;
    const t = await tx.template.findFirst({ where: { id: templateId, vaultId, deletedAt: null }, select: { id: true } });
    if (!t) throw new NotFoundException({ code: "TEMPLATE_NOT_FOUND", message: "Template not found" });
  }

  private async orConflict(result: Template | null, id: string) {
    if (!result) {
      const current = await this.prisma.template.findUnique({ where: { id } });
      throw new ConflictException({
        code: "REVISION_CONFLICT",
        message: "The template changed since you loaded it",
        details: current ? templateDto(current) : undefined,
      });
    }
    return templateDto(result);
  }
}

