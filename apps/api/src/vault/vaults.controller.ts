import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, Inject, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import {
  changesQuerySchema,
  createVaultSchema,
  idSchema,
  renameVaultSchema,
  type ChangesQuery,
  type CreateVaultRequest,
  type RenameVaultRequest,
} from "@pm/validation";
import { Prisma, type KeyEnvelope, type Vault } from "@prisma/client";
import { AccessService, assertRecentStepUp } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { notify } from "../notifications/notifications";
import { b64, folderDto, itemDto, templateDto, unb64 } from "./mappers";

const envelopeDto = (e: KeyEnvelope) => ({ keyVersion: e.keyVersion, envelope: b64(e.envelope) });

@Controller()
@UseGuards(SessionGuard)
export class VaultsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * A new vault, or a template library. The vault key arrives already sealed to the creator's public key. Every vault,
   * the first one included, takes `vault.create`: everyone has it through the Member role, and a person's Deny rule
   * takes it away (ADR-017).
   */
  @Post("vaults")
  async create(@Body(new ZodPipe(createVaultSchema)) body: CreateVaultRequest, @Req() req: AuthedRequest) {
    const userId = req.session.userId;
    let data: Prisma.VaultUncheckedCreateInput;
    if (body.library === "organization") {
      const orgId = await this.access.requireOrg(userId, "org_template.manage");
      if (await this.prisma.vault.count({ where: { kind: "LIBRARY", orgId, ownerId: null } })) throw new ConflictException({ code: "LIBRARY_EXISTS", message: "The organization already has a template library" });
      data = { id: body.id, kind: "LIBRARY", orgId, ownerId: null, metaCt: unb64(body.metaCt) };
    } else if (body.library === "personal") {
      if (await this.prisma.vault.count({ where: { kind: "LIBRARY", ownerId: userId } })) throw new ConflictException({ code: "LIBRARY_EXISTS", message: "You already have a template library" });
      data = { id: body.id, kind: "LIBRARY", ownerId: userId, metaCt: unb64(body.metaCt) };
    } else {
      // Someone in no organization has nobody to set rules for them (and no Member role to check).
      if (await this.access.personOrg(userId)) await this.access.requireOrg(userId, "vault.create");
      const owned = await this.prisma.vault.count({ where: { kind: "STANDARD", ownerId: userId } });
      if (owned >= this.config.MAX_VAULTS_PER_USER) {
        throw new ConflictException({ code: "VAULT_LIMIT", message: `You can own up to ${this.config.MAX_VAULTS_PER_USER} vaults` });
      }
      data = { id: body.id, ownerId: userId, metaCt: unb64(body.metaCt) };
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.vault.create({ data });
        await tx.keyEnvelope.create({ data: { vaultId: body.id, userId, keyVersion: 1, envelope: unb64(body.envelope) } });
        await this.audit.append(
          { actorId: userId, action: body.library ? "library.create" : "vault.create", resource: `vault:${body.id}`, outcome: "success", ip: req.ip, ...(body.library ? { detail: { library: body.library } } : {}) },
          tx,
        );
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        // The id, or a second library raced past the check above (a partial unique index stops it).
        throw new ConflictException({ code: body.library ? "LIBRARY_EXISTS" : "ID_TAKEN", message: body.library ? "That template library already exists" : "Identifier already in use" });
      }
      throw e;
    }
    return { id: body.id, revision: 0 };
  }

  /** Vaults for items: your own first (oldest first), then those shared with you, each with your key envelope(s). */
  @Get("vaults")
  async list(@Req() req: AuthedRequest) {
    const userId = req.session.userId;
    const now = new Date();
    // A shared vault is listed only while the share lasts: its envelope outlives an expired grant until someone removes it.
    const shares = await this.prisma.grant.findMany({
      where: {
        userId,
        effect: "ALLOW",
        scopeType: "vault",
        AND: [{ OR: [{ validFrom: null }, { validFrom: { lte: now } }] }, { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
      },
      select: { scopeId: true },
      distinct: ["scopeId"],
    });
    const vaults = await this.prisma.vault.findMany({
      where: { kind: "STANDARD", OR: [{ ownerId: userId }, { id: { in: shares.map((g) => g.scopeId) }, envelopes: { some: { userId } } }] },
      include: { envelopes: { where: { userId }, orderBy: { keyVersion: "asc" } } },
      orderBy: { createdAt: "asc" },
    });
    const ids = vaults.map((v) => v.id);
    // How many people can open each vault, so the app can tell a private vault from a shared one, and how much is in it.
    const [people, counts, owners] = await Promise.all([
      this.prisma.keyEnvelope.findMany({ where: { vaultId: { in: ids } }, select: { vaultId: true, userId: true }, distinct: ["vaultId", "userId"] }),
      this.prisma.item.groupBy({ by: ["vaultId"], where: { vaultId: { in: ids }, deletedAt: null }, _count: { _all: true } }),
      this.prisma.user.findMany({ where: { id: { in: [...new Set(vaults.map((v) => v.ownerId).filter((x): x is string => !!x))] } }, select: { id: true, email: true } }),
    ]);
    const members = new Map<string, number>();
    for (const p of people) members.set(p.vaultId, (members.get(p.vaultId) ?? 0) + 1);
    const items = new Map(counts.map((c) => [c.vaultId, c._count._all] as const));
    const emails = new Map(owners.map((u) => [u.id, u.email] as const));
    const mine = vaults.filter((v) => v.ownerId === userId);
    return {
      vaults: [...mine, ...vaults.filter((v) => v.ownerId !== userId)].map((v) => ({
        id: v.id,
        kind: v.kind,
        metaCt: b64(v.metaCt),
        templateId: v.templateId,
        owner: v.ownerId === userId,
        ownerEmail: v.ownerId ? (emails.get(v.ownerId) ?? null) : null,
        members: members.get(v.id) ?? 1,
        items: items.get(v.id) ?? 0,
        createdAt: v.createdAt.toISOString(),
        revision: v.revision,
        envelopes: v.envelopes.map(envelopeDto),
      })),
      limit: this.config.MAX_VAULTS_PER_USER,
    };
  }

  /**
   * Your template libraries: your own, and the organization's. For the organization's, people who may manage it also
   * get who still needs its key sealed to them (the server cannot do that) and who left and should lose it.
   */
  @Get("libraries")
  async libraries(@Req() req: AuthedRequest) {
    const userId = req.session.userId;
    const membership = await this.prisma.membership.findFirst({ where: { userId, suspendedAt: null } });
    const [personal, org] = await Promise.all([
      this.prisma.vault.findFirst({ where: { kind: "LIBRARY", ownerId: userId }, include: { envelopes: { where: { userId }, orderBy: { keyVersion: "asc" } } } }),
      membership ? this.prisma.vault.findFirst({ where: { kind: "LIBRARY", ownerId: null, orgId: membership.orgId }, include: { envelopes: { where: { userId }, orderBy: { keyVersion: "asc" } } } }) : null,
    ]);
    const canManage = membership ? await this.access.holdsOrg(userId, "org_template.manage") : false;
    const dto = (v: Vault & { envelopes: KeyEnvelope[] }) => ({ id: v.id, kind: v.kind, metaCt: b64(v.metaCt), revision: v.revision, envelopes: v.envelopes.map(envelopeDto) });

    let organization = null;
    if (org) {
      const base = { ...dto(org), canManage, pending: [] as unknown[], leavers: [] as unknown[], keyVersion: 0 };
      if (canManage) {
        const max = (await this.prisma.keyEnvelope.aggregate({ where: { vaultId: org.id }, _max: { keyVersion: true } }))._max.keyVersion ?? 0;
        const holders = await this.prisma.keyEnvelope.findMany({ where: { vaultId: org.id, keyVersion: max }, select: { userId: true } });
        const holding = new Set(holders.map((h) => h.userId));
        const active = await this.prisma.membership.findMany({
          where: { orgId: org.orgId!, suspendedAt: null, user: { status: "ACTIVE", publicKey: { not: null } } },
          include: { user: { select: { id: true, email: true, publicKey: true, publicKeyFingerprint: true } } },
        });
        const activeIds = new Set(active.map((m) => m.userId));
        base.keyVersion = max;
        base.pending = active.filter((m) => !holding.has(m.userId)).map((m) => ({ userId: m.user.id, email: m.user.email, publicKey: b64(m.user.publicKey!), publicKeyFingerprint: m.user.publicKeyFingerprint }));
        base.leavers = [...holding].filter((id) => !activeIds.has(id));
      }
      organization = base;
    }
    return { personal: personal ? dto(personal) : null, organization, canCreateOrganization: !!membership && !org && canManage };
  }

  /** Renames a vault. The name is encrypted in the browser, so the client sends the new ciphertext. */
  @Put("vaults/:id/meta")
  @HttpCode(200)
  async rename(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(renameVaultSchema)) body: RenameVaultRequest, @Req() req: AuthedRequest) {
    const userId = req.session.userId;
    await this.access.require(userId, id, "vault.update");
    await this.prisma.$transaction(async (tx) => {
      // Written first: the row lock waits out a rotation in progress, so the check below sees its new key.
      await tx.vault.update({ where: { id }, data: { metaCt: unb64(body.metaCt), revision: { increment: 1 } } });
      const max = await tx.keyEnvelope.aggregate({ where: { vaultId: id }, _max: { keyVersion: true } });
      if (body.keyVersion !== (max._max.keyVersion ?? 0)) {
        throw new ConflictException({ code: "KEY_VERSION_STALE", message: "The vault key was rotated; reload and retry" });
      }
      await this.audit.append({ actorId: userId, action: "vault.rename", resource: `vault:${id}`, outcome: "success", ip: req.ip }, tx);
    });
    return { id };
  }

  /**
   * Deletes a vault and everything in it, for everyone. Only its owner may, after confirming their password, and never
   * their last vault (the app needs one to open). Template libraries are not deleted this way.
   */
  @Delete("vaults/:id")
  @HttpCode(200)
  async remove(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    const userId = req.session.userId;
    await this.access.require(userId, id, "vault.delete");
    const vault = await this.prisma.vault.findUniqueOrThrow({ where: { id }, select: { ownerId: true, kind: true } });
    if (vault.ownerId !== userId) throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "Only the owner can delete a vault" });
    if (vault.kind !== "STANDARD") throw new BadRequestException({ code: "VAULT_KIND", message: "Template libraries cannot be deleted" });
    assertRecentStepUp(req.session.stepUpAt);
    if ((await this.prisma.vault.count({ where: { kind: "STANDARD", ownerId: userId } })) <= 1) {
      throw new ConflictException({ code: "LAST_VAULT", message: "Keep at least one vault. Create another first." });
    }
    const removed = await this.prisma.$transaction(
      async (tx) => {
        const [items, folders, people, scopePeople] = await Promise.all([
          tx.item.count({ where: { vaultId: id } }),
          tx.folder.findMany({ where: { vaultId: id }, select: { id: true } }),
          tx.keyEnvelope.findMany({ where: { vaultId: id, userId: { not: userId } }, select: { userId: true }, distinct: ["userId"] }),
          tx.scopeEnvelope.findMany({ where: { scopeKey: { vaultId: id }, userId: { not: userId } }, select: { userId: true }, distinct: ["userId"] }),
        ]);
        const itemIds = (await tx.item.findMany({ where: { vaultId: id }, select: { id: true } })).map((i) => i.id);
        await tx.grant.deleteMany({
          where: { OR: [{ scopeType: "vault", scopeId: id }, { scopeType: "folder", scopeId: { in: folders.map((f) => f.id) } }, { scopeType: "item", scopeId: { in: itemIds } }] },
        });
        await tx.invitation.deleteMany({ where: { kind: "SHARE", usedAt: null, payload: { path: ["vaultId"], equals: id } } });
        await tx.vault.delete({ where: { id } }); // folders, items, history, files, templates, keys and shares cascade
        for (const u of new Set([...people, ...scopePeople].map((p) => p.userId))) await notify(tx, u, "share.removed", { vaultId: id });
        await this.audit.append({ actorId: userId, action: "vault.delete", resource: `vault:${id}`, outcome: "success", ip: req.ip, detail: { items, folders: folders.length } }, tx);
        return { items, folders: folders.length };
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    return { id, ...removed };
  }

  /** Everything changed after `cursor`, oldest first, including tombstones. A library holds only templates. */
  @Get("vaults/:id/changes")
  async changes(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Query(new ZodPipe(changesQuerySchema)) q: ChangesQuery,
    @Req() req: AuthedRequest,
  ) {
    const me = req.session.userId;
    await this.access.require(me, id, "vault.read");
    const { kind } = await this.prisma.vault.findUniqueOrThrow({ where: { id }, select: { kind: true } });
    await this.access.require(me, id, kind === "LIBRARY" ? "template.read" : "item.read");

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
