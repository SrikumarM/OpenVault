import { Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, Inject, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import {
  changesQuerySchema,
  createVaultSchema,
  idSchema,
  renameVaultSchema,
  type ChangesQuery,
  type CreateVaultRequest,
  type RenameVaultRequest,
} from "@pm/validation";
import { Prisma } from "@prisma/client";
import { AccessService, STEP_UP_WINDOW_SECONDS } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { notify } from "../notifications/notifications";
import { PrismaService } from "../common/prisma.service";
import { b64, folderDto, itemDto, templateDto, unb64 } from "./mappers";

@Controller("vaults")
@UseGuards(SessionGuard)
export class VaultsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Personal vault. The vault key arrives already sealed to the creator's public key. */
  @Post()
  async create(@Body(new ZodPipe(createVaultSchema)) body: CreateVaultRequest, @Req() req: AuthedRequest) {
    const userId = req.session.userId;
    const owned = await this.prisma.vault.count({ where: { ownerId: userId } });
    if (owned >= this.config.MAX_VAULTS_PER_USER) {
      throw new ConflictException({ code: "VAULT_LIMIT", message: `You can own at most ${this.config.MAX_VAULTS_PER_USER} vaults` });
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.vault.create({ data: { id: body.id, ownerId: userId, metaCt: unb64(body.metaCt) } });
        await tx.keyEnvelope.create({
          data: { vaultId: body.id, userId, keyVersion: 1, envelope: unb64(body.envelope) },
        });
        await this.audit.append(
          { actorId: userId, action: "vault.create", resource: `vault:${body.id}`, outcome: "success", ip: req.ip },
          tx,
        );
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new ConflictException({ code: "ID_TAKEN", message: "Identifier already in use" });
      }
      throw e;
    }
    return { id: body.id, revision: 0 };
  }

  /** Vaults the caller can open, each with the key envelope(s) addressed to them. */
  @Get()
  async list(@Req() req: AuthedRequest) {
    const userId = req.session.userId;
    const vaults = await this.prisma.vault.findMany({
      where: { OR: [{ ownerId: userId }, { envelopes: { some: { userId } } }] },
      include: { envelopes: { where: { userId }, orderBy: { keyVersion: "asc" } } },
      orderBy: { createdAt: "asc" },
    });
    // How many people can open each vault, so the app can tell a private vault from a shared one.
    const people = await this.prisma.keyEnvelope.findMany({ where: { vaultId: { in: vaults.map((v) => v.id) } }, select: { vaultId: true, userId: true }, distinct: ["vaultId", "userId"] });
    const members = new Map<string, number>();
    for (const p of people) members.set(p.vaultId, (members.get(p.vaultId) ?? 0) + 1);
    return {
      vaults: vaults.map((v) => ({
        id: v.id,
        metaCt: b64(v.metaCt),
        templateId: v.templateId,
        owner: v.ownerId === userId,
        members: members.get(v.id) ?? 1,
        revision: v.revision,
        envelopes: v.envelopes.map((e) => ({ keyVersion: e.keyVersion, envelope: b64(e.envelope) })),
      })),
    };
  }

  /** Renames a vault. The name is encrypted in the browser, so the client sends the new ciphertext. */
  @Put(":id/meta")
  @HttpCode(200)
  async rename(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(renameVaultSchema)) body: RenameVaultRequest, @Req() req: AuthedRequest) {
    const userId = req.session.userId;
    await this.access.require(userId, id, "vault.update");
    await this.prisma.$transaction(async (tx) => {
      const max = await tx.keyEnvelope.aggregate({ where: { vaultId: id }, _max: { keyVersion: true } });
      if (body.keyVersion !== (max._max.keyVersion ?? 0)) {
        throw new ConflictException({ code: "KEY_VERSION_STALE", message: "The vault key was rotated; reload and retry" });
      }
      await tx.vault.update({ where: { id }, data: { metaCt: unb64(body.metaCt), revision: { increment: 1 } } });
      await this.audit.append({ actorId: userId, action: "vault.rename", resource: `vault:${id}`, outcome: "success", ip: req.ip }, tx);
    });
    return { id };
  }

  /**
   * Deletes a vault for everyone, for good: items, history, bin, templates, files and every member's access.
   * Only the owner may, and only right after confirming the password.
   */
  @Delete(":id")
  @HttpCode(200)
  async remove(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    const userId = req.session.userId;
    await this.access.require(userId, id, "vault.delete");
    const vault = await this.prisma.vault.findUniqueOrThrow({ where: { id }, select: { ownerId: true } });
    if (vault.ownerId !== userId) throw new ForbiddenException({ code: "OWNER_ONLY", message: "Only the owner can delete a vault" });
    const at = req.session.stepUpAt;
    if (!at || Date.now() - at.getTime() > STEP_UP_WINDOW_SECONDS * 1000) {
      throw new ForbiddenException({ code: "STEP_UP_REQUIRED", message: "Re-enter your password to continue" });
    }
    return this.prisma.$transaction(
      async (tx) => {
        const members = (await tx.keyEnvelope.findMany({ where: { vaultId: id, userId: { not: userId } }, select: { userId: true }, distinct: ["userId"] })).map((m) => m.userId);
        const [items, folders] = await Promise.all([tx.item.findMany({ where: { vaultId: id }, select: { id: true } }), tx.folder.findMany({ where: { vaultId: id }, select: { id: true } })]);
        await tx.grant.deleteMany({
          where: { OR: [{ scopeType: "vault", scopeId: id }, { scopeType: "folder", scopeId: { in: folders.map((f) => f.id) } }, { scopeType: "item", scopeId: { in: items.map((i) => i.id) } }] },
        });
        await tx.invitation.deleteMany({ where: { kind: "SHARE", usedAt: null, payload: { path: ["vaultId"], equals: id } } });
        for (const m of members) await notify(tx, m, "share.removed", { vaultId: id });
        // Items, folders, templates, history, files and key envelopes go with the vault (cascading deletes).
        await tx.vault.delete({ where: { id } });
        await this.audit.append({ actorId: userId, action: "vault.delete", resource: `vault:${id}`, outcome: "success", ip: req.ip, detail: { items: items.length, members: members.length } }, tx);
        return { deleted: id };
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
  }

  /** Everything changed after `cursor`, oldest first, including tombstones. */
  @Get(":id/changes")
  async changes(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Query(new ZodPipe(changesQuerySchema)) q: ChangesQuery,
    @Req() req: AuthedRequest,
  ) {
    await this.access.require(req.session.userId, id, "vault.read");
    await this.access.require(req.session.userId, id, "item.read");

    const where = { vaultId: id, seq: { gt: q.cursor } };
    const [items, folders, templates] = await Promise.all([
      this.prisma.item.findMany({ where, orderBy: { seq: "asc" }, take: q.limit + 1 }),
      this.prisma.folder.findMany({ where, orderBy: { seq: "asc" }, take: q.limit + 1 }),
      this.prisma.template.findMany({ where, orderBy: { seq: "asc" }, take: q.limit + 1 }),
    ]);
    const merged = [
      ...items.map((i) => ({ kind: "item" as const, seq: i.seq, row: i })),
      ...folders.map((f) => ({ kind: "folder" as const, seq: f.seq, row: f })),
      ...templates.map((t) => ({ kind: "template" as const, seq: t.seq, row: t })),
    ].sort((a, b) => a.seq - b.seq);
    const page = merged.slice(0, q.limit);
    const hasMore = merged.length > q.limit;

    return {
      items: page.filter((p) => p.kind === "item").map((p) => itemDto(p.row as never)),
      folders: page.filter((p) => p.kind === "folder").map((p) => folderDto(p.row as never)),
      templates: page.filter((p) => p.kind === "template").map((p) => templateDto(p.row as never)),
      cursor: page.length ? page[page.length - 1]!.seq : q.cursor,
      hasMore,
    };
  }
}
