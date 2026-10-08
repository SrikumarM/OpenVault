import { Body, ConflictException, Controller, Get, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import {
  changesQuerySchema,
  createVaultSchema,
  idSchema,
  type ChangesQuery,
  type CreateVaultRequest,
} from "@pm/validation";
import { Prisma } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { b64, folderDto, itemDto, unb64 } from "./mappers";

@Controller("vaults")
@UseGuards(SessionGuard)
export class VaultsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /** Personal vault. The vault key arrives already sealed to the creator's public key. */
  @Post()
  async create(@Body(new ZodPipe(createVaultSchema)) body: CreateVaultRequest, @Req() req: AuthedRequest) {
    const userId = req.session.userId;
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
    return {
      vaults: vaults.map((v) => ({
        id: v.id,
        metaCt: b64(v.metaCt),
        revision: v.revision,
        envelopes: v.envelopes.map((e) => ({ keyVersion: e.keyVersion, envelope: b64(e.envelope) })),
      })),
    };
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
    const [items, folders] = await Promise.all([
      this.prisma.item.findMany({ where, orderBy: { seq: "asc" }, take: q.limit + 1 }),
      this.prisma.folder.findMany({ where, orderBy: { seq: "asc" }, take: q.limit + 1 }),
    ]);
    const merged = [
      ...items.map((i) => ({ kind: "item" as const, seq: i.seq, row: i })),
      ...folders.map((f) => ({ kind: "folder" as const, seq: f.seq, row: f })),
    ].sort((a, b) => a.seq - b.seq);
    const page = merged.slice(0, q.limit);
    const hasMore = merged.length > q.limit;

    return {
      items: page.filter((p) => p.kind === "item").map((p) => itemDto(p.row as never)),
      folders: page.filter((p) => p.kind === "folder").map((p) => folderDto(p.row as never)),
      cursor: page.length ? page[page.length - 1]!.seq : q.cursor,
      hasMore,
    };
  }
}
