import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Param, Patch, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import {
  addScopeMemberSchema,
  createScopeSchema,
  deleteScopeSchema,
  governedQuerySchema,
  idSchema,
  rotateScopeSchema,
  scopeTemplateSchema,
  updateScopeMemberSchema,
  type AddScopeMemberRequest,
  type CreateScopeRequest,
  type DeleteScopeRequest,
  type GovernedQuery,
  type RotateScopeRequest,
  type ScopeTemplateRequest,
  type ShareLevel,
  type UpdateScopeMemberRequest,
} from "@pm/validation";
import { Prisma, type ScopeKey, type ScopeType } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { fingerprintOfKey } from "../auth/key-material";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { notify } from "../notifications/notifications";
import { nextSeq } from "./items.controller";
import { b64, unb64 } from "./mappers";
import { ScopeService, kidOf, scopeKid, wrongKey, type GovernedRows } from "./scopes.service";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

/** What each level gives on a shared folder or item. Never delete, purge or sharing it on. */
export function levelPermissions(scopeType: ScopeType, level: ShareLevel): string[] {
  if (scopeType === "ITEM") return level === "edit" ? ["item.read", "item.update", "item.history_read"] : ["item.read"];
  return level === "edit" ? ["folder.read", "item.read", "item.create", "item.update", "item.history_read", "folder.create"] : ["folder.read", "item.read"];
}
const levelOf = (permissions: string[]): ShareLevel => (permissions.includes("item.update") ? "edit" : "read");
const grantScope = (t: ScopeType) => (t === "FOLDER" ? "folder" : "item");

function governedDto(g: GovernedRows) {
  return {
    items: g.items.map((i) => ({ id: i.id, revision: i.revision, wrappedDek: b64(i.wrappedDek) })),
    versions: g.versions.map((v) => ({ id: v.id, itemId: v.itemId, revision: v.revision, wrappedDek: b64(v.wrappedDek) })),
    attachments: g.attachments.map((a) => ({ id: a.id, wrappedKey: b64(a.wrappedKey) })),
    folders: g.folders.map((f) => ({ id: f.id, revision: f.revision, nameCt: b64(f.nameCt) })),
    scopes: g.scopes.map((s) => ({ id: s.id, keyVersion: s.keyVersion, parentWrap: b64(s.parentWrap) })),
  };
}

/**
 * Sharing one folder or one item (README section 39). The browser does all the cryptography: it makes a key for the
 * folder or item, moves everything inside under it, and seals it to each recipient. The server checks that nothing
 * was missed, that every new ciphertext names the right key, and that the sharer may give what they give.
 */
@Controller()
@UseGuards(SessionGuard)
export class ScopesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly scopes: ScopeService,
  ) {}

  /** Where a folder or item is, for permission checks (an item needs its folder for the chain). */
  private async target(vaultId: string, scopeType: ScopeType, scopeId: string): Promise<{ folderId: string | null; itemId?: string }> {
    if (scopeType === "FOLDER") {
      const f = await this.prisma.folder.findFirst({ where: { id: scopeId, vaultId, deletedAt: null } });
      if (!f) throw notFound();
      return { folderId: f.id };
    }
    const i = await this.prisma.item.findFirst({ where: { id: scopeId, vaultId, deletedAt: null } });
    if (!i) throw notFound();
    return { folderId: i.folderId, itemId: i.id };
  }

  private async scope(id: string): Promise<ScopeKey> {
    const s = await this.prisma.scopeKey.findUnique({ where: { id } });
    if (!s) throw notFound();
    return s;
  }

  /** A recipient must be an active colleague with the key the sharer checked, and not already have the vault. */
  private async recipient(me: string, vaultId: string, userId: string, fingerprint: string) {
    if (userId === me) throw new BadRequestException({ code: "INVALID_RECIPIENT", message: "You cannot share with yourself" });
    const [mine, target, vault] = await Promise.all([
      this.prisma.membership.findFirst({ where: { userId: me, suspendedAt: null } }),
      this.prisma.user.findUnique({ where: { id: userId }, include: { memberships: true } }),
      this.prisma.vault.findUniqueOrThrow({ where: { id: vaultId }, select: { ownerId: true } }),
    ]);
    const sameOrg = !!mine && !!target?.memberships.some((m) => m.orgId === mine.orgId && !m.suspendedAt);
    if (!target || target.status !== "ACTIVE" || !target.publicKey || !sameOrg) throw notFound();
    if (target.id === vault.ownerId) throw new BadRequestException({ code: "INVALID_RECIPIENT", message: "The owner already has everything in this vault" });
    // Against the key itself: the stored label is only what the server says it is.
    if (fingerprintOfKey(target.publicKey) !== fingerprint) throw new ConflictException({ code: "KEY_CHANGED", message: "The recipient's key changed; verify it again" });
    return target;
  }

  /** No escalation: the sharer must hold, at this folder or item, every permission the level gives. */
  private async mayGive(me: string, vaultId: string, scopeType: ScopeType, level: ShareLevel, where: { folderId: string | null; itemId?: string }) {
    for (const p of levelPermissions(scopeType, level)) await this.access.require(me, vaultId, p, where);
  }

  private expiry(s?: string | null): Date | null {
    const at = s ? new Date(s) : null;
    if (at && at.getTime() <= Date.now()) throw new BadRequestException({ code: "INVALID_EXPIRY", message: "Expiry must be in the future" });
    return at;
  }

  private async members(scope: ScopeKey) {
    const [envelopes, grants] = await Promise.all([
      this.prisma.scopeEnvelope.findMany({ where: { scopeKeyId: scope.id }, distinct: ["userId"], include: { user: { select: { email: true } } } }),
      this.prisma.grant.findMany({ where: { scopeType: grantScope(scope.scopeType), scopeId: scope.scopeId } }),
    ]);
    return envelopes.map((e) => {
      const mine = grants.filter((g) => g.userId === e.userId);
      return { userId: e.userId, email: e.user.email, level: levelOf(mine.map((g) => g.permission)), expiresAt: mine[0]?.expiresAt?.toISOString() ?? null };
    });
  }

  /** Shared folders and items of a vault, with their keys (wrapped) and, for those allowed, who has them. */
  @Get("vaults/:id/scopes")
  async list(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    await this.access.require(req.session.userId, id, "item.read");
    const canSee = await this.access.vaultPermissions(req.session.userId, id, ["sharing.read"]);
    const rows = await this.prisma.scopeKey.findMany({ where: { vaultId: id }, orderBy: { createdAt: "asc" } });
    return {
      scopes: await Promise.all(
        rows.map(async (s) => ({
          id: s.id,
          scopeType: s.scopeType,
          scopeId: s.scopeId,
          keyVersion: s.keyVersion,
          parentWrap: b64(s.parentWrap),
          members: canSee.has("sharing.read") ? await this.members(s) : [],
        })),
      ),
    };
  }

  /** Everything a folder or item's key protects (or would protect), so the browser can move it under another key. */
  @Get("vaults/:id/governed")
  async governed(@Param("id", new ZodPipe(idSchema)) id: string, @Query(new ZodPipe(governedQuerySchema)) q: GovernedQuery, @Req() req: AuthedRequest) {
    const where = await this.target(id, q.scopeType, q.scopeId);
    await this.access.require(req.session.userId, id, "sharing.create", where);
    const vs = await this.scopes.load(id);
    const existing = vs.byScopeId.get(q.scopeId) ?? null;
    const itemFolder = q.scopeType === "ITEM" ? where.folderId : undefined;
    const parent = vs.parentOf(q.scopeType, q.scopeId, itemFolder, existing?.id);
    return {
      existing: existing ? { id: existing.id, keyVersion: existing.keyVersion } : null,
      parentKid: vs.kidFor(parent),
      ...governedDto(await this.scopes.governed(id, q.scopeType, q.scopeId)),
      templates: existing ? (await this.prisma.scopeTemplate.findMany({ where: { scopeKeyId: existing.id } })).map((t) => ({ templateId: t.templateId, definitionCt: b64(t.definitionCt) })) : [],
    };
  }

  @Post("vaults/:id/scopes")
  @HttpCode(201)
  async create(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(createScopeSchema)) body: CreateScopeRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const where = await this.target(id, body.scopeType, body.scopeId);
    await this.access.require(me, id, "sharing.create", where);
    const people: { r: CreateScopeRequest["recipients"][number]; user: { id: string }; expiresAt: Date | null }[] = [];
    for (const r of body.recipients) {
      await this.mayGive(me, id, body.scopeType, r.level, where);
      people.push({ r, user: await this.recipient(me, id, r.userId, r.publicKeyFingerprint), expiresAt: this.expiry(r.expiresAt) });
    }
    if (new Set(body.recipients.map((r) => r.userId)).size !== body.recipients.length) throw new BadRequestException({ code: "DUPLICATE_RECIPIENT", message: "Each person once" });
    const kid = scopeKid({ id: body.id, keyVersion: 1 });

    try {
      await this.prisma.$transaction(
        async (tx) => {
          await nextSeq(tx, id); // locks the vault row: nothing else changes while keys move
          const vs = await this.scopes.load(id, tx);
          if (vs.byScopeId.has(body.scopeId)) throw new ConflictException({ code: "ALREADY_SHARED", message: "This is shared already; add people to the existing share" });
          const parent = vs.parentOf(body.scopeType, body.scopeId, where.folderId);
          if (kidOf(unb64(body.parentWrap)) !== vs.kidFor(parent)) throw wrongKey("The new key must be wrapped by the key of the folder or vault it is in");
          const current = await this.scopes.governed(id, body.scopeType, body.scopeId, tx, { id: body.id });
          await this.scopes.applyRewrap(tx, id, current, body.rewrap, kid, () => nextSeq(tx, id));
          await tx.scopeKey.create({ data: { id: body.id, vaultId: id, scopeType: body.scopeType, scopeId: body.scopeId, keyVersion: 1, parentWrap: unb64(body.parentWrap), createdBy: me } });
          for (const t of body.templates) {
            if (kidOf(unb64(t.definitionCt)) !== kid) throw wrongKey();
            await tx.scopeTemplate.create({ data: { scopeKeyId: body.id, templateId: t.templateId, definitionCt: unb64(t.definitionCt) } });
          }
          for (const { r, user, expiresAt } of people) {
            await tx.scopeEnvelope.create({ data: { scopeKeyId: body.id, userId: user.id, keyVersion: 1, envelope: unb64(r.envelope), createdBy: me } });
            await tx.grant.createMany({
              data: levelPermissions(body.scopeType, r.level).map((permission) => ({ userId: user.id, permission, effect: "ALLOW" as const, scopeType: grantScope(body.scopeType), scopeId: body.scopeId, expiresAt })),
            });
            await notify(tx, user.id, "share.scope_received", { vaultId: id, scopeType: body.scopeType });
          }
          await this.audit.append(
            { actorId: me, action: "scope.share", resource: `${grantScope(body.scopeType)}:${body.scopeId}`, outcome: "success", ip: req.ip, detail: { recipients: people.length, levels: body.recipients.map((r) => r.level) } },
            tx,
          );
        },
        { maxWait: 10_000, timeout: 60_000 },
      );
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new ConflictException({ code: "ALREADY_SHARED", message: "This is shared already" });
      throw e;
    }
    return { id: body.id };
  }

  @Post("scopes/:id/members")
  @HttpCode(201)
  async addMember(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(addScopeMemberSchema)) body: AddScopeMemberRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const s = await this.scope(id);
    const where = await this.target(s.vaultId, s.scopeType, s.scopeId);
    await this.access.require(me, s.vaultId, "sharing.create", where);
    await this.mayGive(me, s.vaultId, s.scopeType, body.level, where);
    const user = await this.recipient(me, s.vaultId, body.userId, body.publicKeyFingerprint);
    const expiresAt = this.expiry(body.expiresAt);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.scopeEnvelope.create({ data: { scopeKeyId: id, userId: user.id, keyVersion: s.keyVersion, envelope: unb64(body.envelope), createdBy: me } });
        await tx.grant.createMany({
          data: levelPermissions(s.scopeType, body.level).map((permission) => ({ userId: user.id, permission, effect: "ALLOW" as const, scopeType: grantScope(s.scopeType), scopeId: s.scopeId, expiresAt })),
        });
        await notify(tx, user.id, "share.scope_received", { vaultId: s.vaultId, scopeType: s.scopeType });
        await this.audit.append({ actorId: me, action: "scope.member_add", resource: `${grantScope(s.scopeType)}:${s.scopeId}`, outcome: "success", ip: req.ip, detail: { target: user.id, level: body.level } }, tx);
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new ConflictException({ code: "ALREADY_MEMBER", message: "Already shared with this person" });
      throw e;
    }
    return { userId: user.id };
  }

  /** Change what someone may do, or when it ends. No key changes: the level is enforced by the server. */
  @Patch("scopes/:id/members/:userId")
  async updateMember(@Param("id", new ZodPipe(idSchema)) id: string, @Param("userId", new ZodPipe(idSchema)) userId: string, @Body(new ZodPipe(updateScopeMemberSchema)) body: UpdateScopeMemberRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const s = await this.scope(id);
    const where = await this.target(s.vaultId, s.scopeType, s.scopeId);
    await this.access.require(me, s.vaultId, "sharing.update", where);
    const had = await this.prisma.grant.findMany({ where: { userId, scopeType: grantScope(s.scopeType), scopeId: s.scopeId } });
    if (!had.length) throw notFound();
    const level = body.level ?? levelOf(had.map((g) => g.permission));
    await this.mayGive(me, s.vaultId, s.scopeType, level, where);
    const expiresAt = body.expiresAt === undefined ? (had[0]?.expiresAt ?? null) : this.expiry(body.expiresAt);
    await this.prisma.$transaction(async (tx) => {
      await tx.grant.deleteMany({ where: { userId, scopeType: grantScope(s.scopeType), scopeId: s.scopeId } });
      await tx.grant.createMany({ data: levelPermissions(s.scopeType, level).map((permission) => ({ userId, permission, effect: "ALLOW" as const, scopeType: grantScope(s.scopeType), scopeId: s.scopeId, expiresAt })) });
      await this.audit.append({ actorId: me, action: "scope.member_update", resource: `${grantScope(s.scopeType)}:${s.scopeId}`, outcome: "success", ip: req.ip, detail: { target: userId, level, expiresAt: expiresAt?.toISOString() ?? null } }, tx);
    });
    return { userId, level, expiresAt: expiresAt?.toISOString() ?? null };
  }

  /** Removes someone at once. The browser then replaces the scope key so their copy stops opening new data. */
  @Delete("scopes/:id/members/:userId")
  @HttpCode(200)
  async removeMember(@Param("id", new ZodPipe(idSchema)) id: string, @Param("userId", new ZodPipe(idSchema)) userId: string, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const s = await this.scope(id);
    await this.access.require(me, s.vaultId, "sharing.revoke", await this.target(s.vaultId, s.scopeType, s.scopeId));
    const removed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.scopeEnvelope.deleteMany({ where: { scopeKeyId: id, userId } });
      if (!count) return false;
      await tx.grant.deleteMany({ where: { userId, scopeType: grantScope(s.scopeType), scopeId: s.scopeId } });
      await notify(tx, userId, "share.removed", { vaultId: s.vaultId });
      await this.audit.append({ actorId: me, action: "scope.member_remove", resource: `${grantScope(s.scopeType)}:${s.scopeId}`, outcome: "success", ip: req.ip, detail: { target: userId } }, tx);
      return true;
    });
    if (!removed) throw notFound();
    return { rotationRequired: true };
  }

  /** A new key for the shared folder or item, sealed to everyone who still has it. */
  @Post("scopes/:id/rotate")
  @HttpCode(200)
  async rotate(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(rotateScopeSchema)) body: RotateScopeRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const s = await this.scope(id);
    const where = await this.target(s.vaultId, s.scopeType, s.scopeId);
    await this.access.require(me, s.vaultId, "sharing.revoke", where);
    if (body.newKeyVersion !== s.keyVersion + 1) throw new ConflictException({ code: "KEY_VERSION_STALE", message: "Unexpected key version", details: { current: s.keyVersion } });
    const kid = scopeKid({ id, keyVersion: body.newKeyVersion });
    await this.prisma.$transaction(
      async (tx) => {
        await nextSeq(tx, s.vaultId);
        const fresh = await tx.scopeKey.findUniqueOrThrow({ where: { id } });
        if (fresh.keyVersion !== s.keyVersion) throw new ConflictException({ code: "KEY_VERSION_STALE", message: "The key was replaced meanwhile" });
        const vs = await this.scopes.load(s.vaultId, tx);
        if (kidOf(unb64(body.parentWrap)) !== vs.kidFor(vs.parentOf(s.scopeType, s.scopeId, where.folderId, s.id))) throw wrongKey();
        const people = (await tx.scopeEnvelope.findMany({ where: { scopeKeyId: id, keyVersion: s.keyVersion }, select: { userId: true } })).map((p) => p.userId);
        const given = body.envelopes.map((e) => e.userId);
        if (new Set(given).size !== given.length || given.length !== people.length || !people.every((p) => given.includes(p))) {
          throw new BadRequestException({ code: "ENVELOPES_MISMATCH", message: "Envelopes must cover exactly the people who still have this share" });
        }
        await this.scopes.applyRewrap(tx, s.vaultId, await this.scopes.governed(s.vaultId, s.scopeType, s.scopeId, tx), body.rewrap, kid, () => nextSeq(tx, s.vaultId));
        const templates = await tx.scopeTemplate.findMany({ where: { scopeKeyId: id }, select: { templateId: true } });
        if (templates.length !== body.templates.length || !templates.every((t) => body.templates.some((b) => b.templateId === t.templateId))) {
          throw new ConflictException({ code: "SCOPE_CHANGED", message: "Template copies changed; reload and try again" });
        }
        for (const t of body.templates) {
          if (kidOf(unb64(t.definitionCt)) !== kid) throw wrongKey();
          await tx.scopeTemplate.update({ where: { scopeKeyId_templateId: { scopeKeyId: id, templateId: t.templateId } }, data: { definitionCt: unb64(t.definitionCt) } });
        }
        await tx.scopeKey.update({ where: { id }, data: { keyVersion: body.newKeyVersion, parentWrap: unb64(body.parentWrap) } });
        await tx.scopeEnvelope.deleteMany({ where: { scopeKeyId: id } });
        if (body.envelopes.length) {
          await tx.scopeEnvelope.createMany({ data: body.envelopes.map((e) => ({ scopeKeyId: id, userId: e.userId, keyVersion: body.newKeyVersion, envelope: unb64(e.envelope), createdBy: me })) });
        }
        await this.audit.append({ actorId: me, action: "scope.rotate", resource: `${grantScope(s.scopeType)}:${s.scopeId}`, outcome: "success", ip: req.ip, detail: { keyVersion: body.newKeyVersion } }, tx);
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    return { keyVersion: body.newKeyVersion };
  }

  /** Stops sharing entirely: everything goes back under the parent key, and every recipient loses access. */
  @Delete("scopes/:id")
  @HttpCode(200)
  async remove(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(deleteScopeSchema)) body: DeleteScopeRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const s = await this.scope(id);
    const where = await this.target(s.vaultId, s.scopeType, s.scopeId);
    await this.access.require(me, s.vaultId, "sharing.revoke", where);
    await this.prisma.$transaction(
      async (tx) => {
        await nextSeq(tx, s.vaultId);
        const vs = await this.scopes.load(s.vaultId, tx);
        const parentKid = vs.kidFor(vs.parentOf(s.scopeType, s.scopeId, where.folderId, s.id));
        await this.scopes.applyRewrap(tx, s.vaultId, await this.scopes.governed(s.vaultId, s.scopeType, s.scopeId, tx), body.rewrap, parentKid, () => nextSeq(tx, s.vaultId));
        const people = (await tx.scopeEnvelope.findMany({ where: { scopeKeyId: id }, select: { userId: true }, distinct: ["userId"] })).map((p) => p.userId);
        await tx.grant.deleteMany({ where: { scopeType: grantScope(s.scopeType), scopeId: s.scopeId, userId: { in: people } } });
        for (const p of people) await notify(tx, p, "share.removed", { vaultId: s.vaultId });
        await tx.scopeKey.delete({ where: { id } }); // envelopes and template copies go with it
        await this.audit.append({ actorId: me, action: "scope.unshare", resource: `${grantScope(s.scopeType)}:${s.scopeId}`, outcome: "success", ip: req.ip, detail: { recipients: people.length } }, tx);
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    return { deleted: id };
  }

  /** A template copy for the recipients, when an item with a template they do not have yet appears in the share. */
  @Put("scopes/:id/templates")
  @HttpCode(200)
  async putTemplate(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(scopeTemplateSchema)) body: ScopeTemplateRequest, @Req() req: AuthedRequest) {
    const s = await this.scope(id);
    await this.access.require(req.session.userId, s.vaultId, "item.create", await this.target(s.vaultId, s.scopeType, s.scopeId));
    if (kidOf(unb64(body.definitionCt)) !== scopeKid(s)) throw wrongKey();
    const t = await this.prisma.template.findFirst({ where: { id: body.templateId, vaultId: s.vaultId, deletedAt: null } });
    if (!t) throw notFound();
    await this.prisma.scopeTemplate.upsert({
      where: { scopeKeyId_templateId: { scopeKeyId: id, templateId: body.templateId } },
      create: { scopeKeyId: id, templateId: body.templateId, definitionCt: unb64(body.definitionCt) },
      update: { definitionCt: unb64(body.definitionCt) },
    });
    return { templateId: body.templateId };
  }

  /**
   * Folders and items other people shared with me, each with my envelope, the keys of shared parts nested inside,
   * and the encrypted contents. Expired shares are left out (the server also refuses them).
   */
  @Get("shared-with-me")
  async sharedWithMe(@Req() req: AuthedRequest) {
    const me = req.session.userId;
    const now = new Date();
    const envelopes = await this.prisma.scopeEnvelope.findMany({ where: { userId: me }, include: { scopeKey: true }, orderBy: { createdAt: "asc" } });
    const out = [];
    for (const e of envelopes) {
      const s = e.scopeKey;
      if (e.keyVersion !== s.keyVersion) continue; // an envelope for a replaced key
      const grants = await this.prisma.grant.findMany({ where: { userId: me, scopeType: grantScope(s.scopeType), scopeId: s.scopeId } });
      const live = grants.filter((g) => !g.expiresAt || g.expiresAt > now);
      if (!live.length) continue;
      // The same check as opening it: an organization Deny, or roles without the right, win over the share (ADR-017, ADR-018).
      const item = s.scopeType === "ITEM" ? await this.prisma.item.findFirst({ where: { id: s.scopeId, vaultId: s.vaultId }, select: { folderId: true } }) : null;
      const at = s.scopeType === "FOLDER" ? { folderId: s.scopeId } : { folderId: item?.folderId ?? null, itemId: s.scopeId };
      try {
        for (const p of levelPermissions(s.scopeType, "read")) await this.access.require(me, s.vaultId, p, at);
      } catch (err) {
        if (err instanceof ForbiddenException || err instanceof NotFoundException) continue;
        throw err;
      }
      const vault = await this.prisma.vault.findUnique({ where: { id: s.vaultId }, select: { ownerId: true } });
      const owner = vault?.ownerId ? await this.prisma.user.findUnique({ where: { id: vault.ownerId }, select: { email: true } }) : null;
      const vs = await this.scopes.load(s.vaultId);
      // Folders: the shared one and everything below it (not in the bin). Items: in those folders, or the one item.
      let folderIds: string[] = [];
      if (s.scopeType === "FOLDER") {
        folderIds = [s.scopeId];
        for (let i = 0; i < folderIds.length && folderIds.length < 20000; i++) for (const [id, p] of vs.parents) if (p === folderIds[i] && !folderIds.includes(id)) folderIds.push(id);
      }
      const [folders, items] = await Promise.all([
        folderIds.length ? this.prisma.folder.findMany({ where: { id: { in: folderIds }, deletedAt: null } }) : Promise.resolve([]),
        this.prisma.item.findMany({ where: s.scopeType === "FOLDER" ? { vaultId: s.vaultId, folderId: { in: folderIds }, deletedAt: null } : { id: s.scopeId, deletedAt: null } }),
      ]);
      const inside = new Set([...folderIds, ...items.map((i) => i.id)]);
      const nested = [...vs.byScopeId.values()].filter((x) => x.id !== s.id && inside.has(x.scopeId));
      const templateRows = await this.prisma.scopeTemplate.findMany({ where: { scopeKeyId: { in: [s.id, ...nested.map((n) => n.id)] } } });
      out.push({
        scope: { id: s.id, scopeType: s.scopeType, scopeId: s.scopeId, keyVersion: s.keyVersion, vaultId: s.vaultId, ownerEmail: owner?.email ?? null, level: levelOf(live.map((g) => g.permission)), expiresAt: live[0]?.expiresAt?.toISOString() ?? null },
        envelope: b64(e.envelope),
        nested: nested.map((n) => ({ id: n.id, scopeType: n.scopeType, scopeId: n.scopeId, keyVersion: n.keyVersion, parentWrap: b64(n.parentWrap) })),
        folders: folders.map((f) => ({ id: f.id, parentId: f.id === s.scopeId ? null : f.parentId, revision: f.revision, nameCt: b64(f.nameCt), templateId: f.templateId })),
        items: items.map((i) => ({ id: i.id, folderId: i.folderId, revision: i.revision, keyVersion: i.keyVersion, wrappedDek: b64(i.wrappedDek), payloadCt: b64(i.payloadCt), templateId: i.templateId, updatedAt: i.updatedAt.toISOString() })),
        templates: templateRows.map((t) => ({ scopeKeyId: t.scopeKeyId, templateId: t.templateId, definitionCt: b64(t.definitionCt) })),
      });
    }
    return { shares: out };
  }

  /** What I shared, vault by vault: shared folders and items with the people who have them, and each vault's own members. */
  @Get("shared-by-me")
  async sharedByMe(@Req() req: AuthedRequest) {
    const me = req.session.userId;
    const vaults = await this.prisma.vault.findMany({ where: { ownerId: me, kind: "STANDARD" }, select: { id: true }, orderBy: { createdAt: "asc" } });
    const out = [];
    for (const vault of vaults) {
      const rows = await this.prisma.scopeKey.findMany({ where: { vaultId: vault.id }, orderBy: { createdAt: "asc" } });
      const members = await this.prisma.keyEnvelope.findMany({ where: { vaultId: vault.id, userId: { not: me } }, distinct: ["userId"], include: { user: { select: { email: true } } } });
      if (!rows.length && !members.length) continue;
      const vaultGrants = await this.prisma.grant.findMany({ where: { scopeType: "vault", scopeId: vault.id, userId: { in: members.map((m) => m.userId) } } });
      out.push({
        vaultId: vault.id,
        scopes: await Promise.all(rows.map(async (s) => ({ id: s.id, scopeType: s.scopeType, scopeId: s.scopeId, members: await this.members(s) }))),
        vaultMembers: members.map((m) => {
          const g = vaultGrants.filter((x) => x.userId === m.userId);
          return { userId: m.userId, email: m.user.email, level: g.some((x) => x.permission === "item.update") ? "edit" : "read", expiresAt: g[0]?.expiresAt?.toISOString() ?? null };
        }),
      });
    }
    return { vaults: out };
  }
}
