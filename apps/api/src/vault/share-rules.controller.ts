import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Put, Req, UseGuards } from "@nestjs/common";
import {
  idSchema,
  shareRuleCreateSchema,
  shareRuleSyncSchema,
  shareRuleUpdateSchema,
  type ShareRuleCreateRequest,
  type ShareRuleSyncRequest,
  type ShareRuleUpdateRequest,
} from "@pm/validation";
import type { Prisma, ShareRule } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { b64, unb64 } from "./mappers";

export const MAX_RULES_PER_PERSON = 100;
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
type Recipient = { userId: string; level: "read" | "edit"; expiresAt?: string | null };

/**
 * Sharing by rules: "share the items of this vault (or folder) that match these conditions with these people". The
 * server cannot read items, so it cannot match them: the rule's conditions are encrypted with a key only its creator
 * holds, and the creator's browser shares what matches, as ordinary item shares, now and whenever they press Sync.
 * The server keeps the rule, who it is for (plain, like the shares), and which items it has shared.
 */
@Controller("share-rules")
@UseGuards(SessionGuard)
export class ShareRulesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /** Colleagues with a key, not you and not the vault's owner (who has everything already). */
  private async checkRecipients(me: string, vaultId: string, recipients: Recipient[]) {
    const ids = [...new Set(recipients.map((r) => r.userId))];
    if (ids.length !== recipients.length) throw new BadRequestException({ code: "INVALID_RECIPIENT", message: "A person is listed twice" });
    if (ids.includes(me)) throw new BadRequestException({ code: "INVALID_RECIPIENT", message: "You cannot share with yourself" });
    const [mine, vault, people] = await Promise.all([
      this.prisma.membership.findFirst({ where: { userId: me, suspendedAt: null } }),
      this.prisma.vault.findUniqueOrThrow({ where: { id: vaultId }, select: { ownerId: true } }),
      this.prisma.user.findMany({ where: { id: { in: ids } }, include: { memberships: true } }),
    ]);
    for (const id of ids) {
      const p = people.find((u) => u.id === id);
      const colleague = !!mine && !!p?.memberships.some((m) => m.orgId === mine.orgId && !m.suspendedAt);
      if (!p || p.status !== "ACTIVE" || !p.publicKey || !colleague) throw notFound();
      if (p.id === vault.ownerId) throw new BadRequestException({ code: "INVALID_RECIPIENT", message: "The owner already has everything in this vault" });
    }
    for (const r of recipients) {
      if (r.expiresAt && new Date(r.expiresAt).getTime() <= Date.now()) throw new BadRequestException({ code: "INVALID_EXPIRY", message: "Expiry must be in the future" });
    }
  }

  private async mine(me: string, id: string) {
    const rule = await this.prisma.shareRule.findFirst({ where: { id, createdBy: me }, include: { items: { select: { itemId: true } } } });
    if (!rule) throw notFound();
    return rule;
  }

  private async dto(rules: (ShareRule & { items: { itemId: string }[] })[]) {
    const ids = [...new Set(rules.flatMap((r) => (r.recipients as Recipient[]).map((x) => x.userId)))];
    const people = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true } });
    const email = new Map(people.map((p) => [p.id, p.email]));
    return rules.map((r) => ({
      id: r.id,
      vaultId: r.vaultId,
      revision: r.revision,
      ruleCt: b64(r.ruleCt),
      recipients: (r.recipients as Recipient[]).map((x) => ({ ...x, email: email.get(x.userId) ?? null })),
      items: r.items.map((i) => i.itemId),
      lastSyncedAt: r.lastSyncedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  /** Your own rules (nobody else's: the conditions are yours alone). */
  @Get()
  async list(@Req() req: AuthedRequest) {
    const rules = await this.prisma.shareRule.findMany({ where: { createdBy: req.session.userId }, include: { items: { select: { itemId: true } } }, orderBy: { createdAt: "asc" } });
    return { rules: await this.dto(rules) };
  }

  @Get(":id")
  async one(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    return (await this.dto([await this.mine(req.session.userId, id)]))[0];
  }

  @Post()
  @HttpCode(201)
  async create(@Body(new ZodPipe(shareRuleCreateSchema)) body: ShareRuleCreateRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const vault = await this.prisma.vault.findUnique({ where: { id: body.vaultId }, select: { kind: true } });
    if (!vault || vault.kind !== "STANDARD") throw notFound();
    await this.access.require(me, body.vaultId, "sharing.create");
    await this.checkRecipients(me, body.vaultId, body.recipients);
    if ((await this.prisma.shareRule.count({ where: { createdBy: me } })) >= MAX_RULES_PER_PERSON) {
      throw new ConflictException({ code: "TOO_MANY", message: `You can keep at most ${MAX_RULES_PER_PERSON} sharing rules` });
    }
    if (await this.prisma.shareRule.findUnique({ where: { id: body.id }, select: { id: true } })) throw new ConflictException({ code: "ALREADY_EXISTS", message: "A rule with this id exists" });
    await this.prisma.$transaction(async (tx) => {
      await tx.shareRule.create({ data: { id: body.id, vaultId: body.vaultId, createdBy: me, ruleCt: unb64(body.ruleCt), recipients: body.recipients as Prisma.InputJsonValue } });
      await this.audit.append({ actorId: me, action: "share_rule.create", resource: `vault:${body.vaultId}`, outcome: "success", ip: req.ip, detail: { rule: body.id, recipients: body.recipients.length } }, tx);
    });
    return { id: body.id, revision: 1 };
  }

  @Put(":id")
  async update(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(shareRuleUpdateSchema)) body: ShareRuleUpdateRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const rule = await this.mine(me, id);
    await this.access.require(me, rule.vaultId, "sharing.create");
    await this.checkRecipients(me, rule.vaultId, body.recipients);
    const revision = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.shareRule.updateMany({
        where: { id, revision: body.baseRevision },
        data: { ruleCt: unb64(body.ruleCt), recipients: body.recipients as Prisma.InputJsonValue, revision: { increment: 1 } },
      });
      if (!count) throw new ConflictException({ code: "REVISION_CONFLICT", message: "The rule was changed elsewhere; reload it" });
      await this.audit.append({ actorId: me, action: "share_rule.update", resource: `vault:${rule.vaultId}`, outcome: "success", ip: req.ip, detail: { rule: id, recipients: body.recipients.length } }, tx);
      return body.baseRevision + 1;
    });
    return { id, revision };
  }

  /** Removes the rule. What it shared stays shared unless the browser stopped sharing it first (the person chooses). */
  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    const me = req.session.userId;
    const rule = await this.mine(me, id);
    await this.prisma.$transaction(async (tx) => {
      await tx.shareRule.delete({ where: { id } });
      await this.audit.append({ actorId: me, action: "share_rule.delete", resource: `vault:${rule.vaultId}`, outcome: "success", ip: req.ip, detail: { rule: id, items: rule.items.length } }, tx);
    });
  }

  /** After a sync in the browser: which items the rule now shares, and which it stopped sharing. */
  @Post(":id/sync")
  @HttpCode(200)
  async sync(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(shareRuleSyncSchema)) body: ShareRuleSyncRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const rule = await this.mine(me, id);
    // Someone who lost the vault (or the right to share in it) no longer shares through the rule.
    await this.access.require(me, rule.vaultId, "sharing.create");
    // Only live items of that vault can be recorded.
    const live = body.added.length ? await this.prisma.item.findMany({ where: { id: { in: body.added }, vaultId: rule.vaultId, deletedAt: null }, select: { id: true } }) : [];
    return this.prisma.$transaction(async (tx) => {
      if (body.removed.length) await tx.shareRuleItem.deleteMany({ where: { ruleId: id, itemId: { in: body.removed } } });
      if (live.length) await tx.shareRuleItem.createMany({ data: live.map((i) => ({ ruleId: id, itemId: i.id })), skipDuplicates: true });
      const at = new Date();
      await tx.shareRule.update({ where: { id }, data: { lastSyncedAt: at } });
      await this.audit.append({ actorId: me, action: "share_rule.sync", resource: `vault:${rule.vaultId}`, outcome: "success", ip: req.ip, detail: { rule: id, added: live.length, removed: body.removed.length } }, tx);
      const items = await tx.shareRuleItem.count({ where: { ruleId: id } });
      return { items, lastSyncedAt: at.toISOString() };
    });
  }
}
