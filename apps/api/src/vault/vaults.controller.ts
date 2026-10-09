import { Body, ConflictException, Controller, Get, HttpCode, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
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
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { b64, folderDto, itemDto, templateDto, unb64 } from "./mappers";

@Controller("vaults")
@UseGuards(SessionGuard)
export class VaultsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The personal vault. Everyone owns exactly one, created by their browser on first unlock; other people's vaults are
   * reached only through sharing. The vault key arrives already sealed to the creator's public key.
   */
  @Post()
  async create(@Body(new ZodPipe(createVaultSchema)) body: CreateVaultRequest, @Req() req: AuthedRequest) {
    const userId = req.session.userId;
    if (await this.prisma.vault.count({ where: { ownerId: userId } })) {
      throw new ConflictException({ code: "VAULT_LIMIT", message: "You already have a vault" });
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

  /** The caller's own vault first, then vaults shared with them, each with the key envelope(s) addressed to them. */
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
    const owners = new Map(
      (await this.prisma.user.findMany({ where: { id: { in: [...new Set(vaults.map((v) => v.ownerId).filter((x): x is string => !!x))] } }, select: { id: true, email: true } })).map((u) => [u.id, u.email] as const),
    );
    const members = new Map<string, number>();
    for (const p of people) members.set(p.vaultId, (members.get(p.vaultId) ?? 0) + 1);
    return {
      vaults: vaults.map((v) => ({
        id: v.id,
        metaCt: b64(v.metaCt),
        templateId: v.templateId,
        owner: v.ownerId === userId,
        ownerEmail: v.ownerId ? (owners.get(v.ownerId) ?? null) : null,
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
