import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { isPermission, PERMISSIONS } from "@pm/authorization";
import { grantSchema, grantsQuerySchema, idSchema, simulateSchema, type GrantRequest, type GrantsQuery, type SimulateRequest, grantBulkSchema, grantBulkDeleteSchema, type GrantBulkRequest, type GrantBulkDeleteRequest } from "@pm/validation";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { isContentPermission } from "../rbac/system-roles";

/** Vault content permissions are never handed out by administrators: they come from sharing, which needs a key envelope. */
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

@Controller("authz")
@UseGuards(SessionGuard)
export class AuthzController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Like the people list: nobody sets or removes their own rules (lifting a Deny that stops you would be giving yourself
   * more), and only an owner may change rules for another owner, so nobody else can deny an owner their own access.
   */
  private async checkTarget(orgId: string, me: string, target: { userId: string; isOwner: boolean }): Promise<void> {
    if (target.userId === me) throw new BadRequestException({ code: "NOT_SELF", message: "Ask another administrator to change your own rules" });
    if (!target.isOwner) return;
    const mine = await this.prisma.membership.findFirst({ where: { orgId, userId: me }, select: { isOwner: true } });
    if (!mine?.isOwner) throw new ForbiddenException({ code: "OWNER_PROTECTED", message: "Only an owner can change another owner" });
  }

  @Get("permissions")
  permissions() {
    return { permissions: [...PERMISSIONS.entries()].map(([key, risk]) => ({ key, risk })) };
  }

  @Get("members")
  async members(@Req() req: AuthedRequest) {
    const orgId = await this.access.requireOrg(req.session.userId, "member.read");
    const rows = await this.prisma.membership.findMany({
      where: { orgId },
      include: { user: { select: { id: true, email: true, status: true } }, roles: { include: { role: { select: { id: true, name: true } } } } },
    });
    return {
      members: rows.map((m) => ({
        userId: m.userId,
        email: m.user.email,
        status: m.user.status,
        owner: m.isOwner,
        suspended: !!m.suspendedAt,
        roles: m.roles.map((r) => ({ id: r.role.id, name: r.role.name })),
      })),
    };
  }

  @Get("grants")
  async grants(@Query(new ZodPipe(grantsQuerySchema)) q: GrantsQuery, @Req() req: AuthedRequest) {
    const orgId = await this.access.requireOrg(req.session.userId, "permission.read");
    const members = (await this.prisma.membership.findMany({ where: { orgId }, select: { userId: true } })).map((m) => m.userId);
    const rows = await this.prisma.grant.findMany({
      where: { userId: q.userId ? { equals: q.userId, in: members } : { in: members } },
      orderBy: { createdAt: "desc" },
      take: 500,
    });
    return {
      grants: rows.map((g) => ({
        id: g.id,
        userId: g.userId,
        permission: g.permission,
        effect: g.effect,
        scopeType: g.scopeType,
        scopeId: g.scopeId,
        validFrom: g.validFrom?.toISOString() ?? null,
        expiresAt: g.expiresAt?.toISOString() ?? null,
      })),
    };
  }

  @Post("grants")
  @HttpCode(201)
  async assign(@Body(new ZodPipe(grantSchema)) body: GrantRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "permission.assign", req.session.stepUpAt);
    if (!isPermission(body.permission)) throw new BadRequestException({ code: "INVALID_PERMISSION", message: "Unknown permission" });
    // Menus (`*.menu.view`) are fine as a person's rule; what opens vault contents is not (ADR-016).
    const isVaultPermission = isContentPermission(body.permission);

    const target = await this.prisma.membership.findFirst({ where: { orgId, userId: body.userId } });
    if (!target) throw notFound();

    let scopeId: string;
    if (body.scopeType === "organization") {
      scopeId = orgId;
    } else {
      if (!body.scopeId) throw new BadRequestException({ code: "SCOPE_REQUIRED", message: "scopeId is required for a vault grant" });
      const vault = await this.prisma.vault.findFirst({ where: { id: body.scopeId, orgId }, select: { id: true } });
      if (!vault) throw notFound(); // private and other organizations' vaults are invisible to administrators
      scopeId = vault.id;
    }

    if (body.effect === "ALLOW") {
      if (isVaultPermission || body.scopeType !== "organization") {
        throw new BadRequestException({ code: "USE_SHARING", message: "Access to vault contents is granted by sharing the vault, not here" });
      }
      // No escalation: you can only give what you hold yourself.
      await this.access.requireOrg(me, body.permission, req.session.stepUpAt);
    }

    // after the escalation check, so asking yourself for more still answers as escalation
    await this.checkTarget(orgId, me, target);
    const grant = await this.prisma.$transaction(async (tx) => {
      const g = await tx.grant.create({
        data: {
          userId: body.userId,
          permission: body.permission,
          effect: body.effect,
          scopeType: body.scopeType,
          scopeId,
          validFrom: body.validFrom ? new Date(body.validFrom) : null,
          expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
        },
      });
      await tx.user.update({ where: { id: body.userId }, data: { permVersion: { increment: 1 } } });
      await this.audit.append(
        { actorId: me, action: "permission.assign", resource: `user:${body.userId}`, outcome: "success", ip: req.ip, detail: { permission: body.permission, effect: body.effect, scopeType: body.scopeType, scopeId } },
        tx,
      );
      return g;
    });
    return { id: grant.id };
  }

  /**
   * Several rules for one person in one go (one confirmation, one transaction, one audit event per rule). A permission
   * that already has the same rule is skipped. Organization scope only.
   */
  @Post("grants/bulk")
  @HttpCode(201)
  async assignMany(@Body(new ZodPipe(grantBulkSchema)) body: GrantBulkRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "permission.assign", req.session.stepUpAt);
    const target = await this.prisma.membership.findFirst({ where: { orgId, userId: body.userId } });
    if (!target) throw notFound();
    const wanted = [...new Set(body.permissions)];
    for (const p of wanted) {
      if (!isPermission(p)) throw new BadRequestException({ code: "INVALID_PERMISSION", message: `Unknown permission: ${p}` });
      if (body.effect === "ALLOW") {
        if (isContentPermission(p)) throw new BadRequestException({ code: "USE_SHARING", message: "Access to vault contents is granted by sharing the vault, not here" });
        await this.access.requireOrg(me, p, req.session.stepUpAt); // no escalation
      }
    }
    await this.checkTarget(orgId, me, target);
    const existing = new Set(
      (await this.prisma.grant.findMany({ where: { userId: body.userId, effect: body.effect, scopeType: "organization", scopeId: orgId, permission: { in: wanted } }, select: { permission: true } })).map((g) => g.permission),
    );
    const add = wanted.filter((p) => !existing.has(p));
    const ids = await this.prisma.$transaction(async (tx) => {
      const out: string[] = [];
      for (const permission of add) {
        const g = await tx.grant.create({ data: { userId: body.userId, permission, effect: body.effect, scopeType: "organization", scopeId: orgId, expiresAt: body.expiresAt ? new Date(body.expiresAt) : null } });
        out.push(g.id);
        await this.audit.append({ actorId: me, action: "permission.assign", resource: `user:${body.userId}`, outcome: "success", ip: req.ip, detail: { permission, effect: body.effect, scopeType: "organization", scopeId: orgId, bulk: true } }, tx);
      }
      if (out.length) await tx.user.update({ where: { id: body.userId }, data: { permVersion: { increment: 1 } } });
      return out;
    });
    return { ids, added: add.length, skipped: wanted.length - add.length };
  }

  /** Several rules removed in one go (one confirmation, one transaction). */
  @Post("grants/bulk-delete")
  @HttpCode(200)
  async revokeMany(@Body(new ZodPipe(grantBulkDeleteSchema)) body: GrantBulkDeleteRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "permission.revoke", req.session.stepUpAt);
    const grants = await this.prisma.grant.findMany({ where: { id: { in: [...new Set(body.ids)] } } });
    const members = new Map((await this.prisma.membership.findMany({ where: { orgId, userId: { in: grants.map((g) => g.userId) } }, select: { userId: true, isOwner: true } })).map((m) => [m.userId, m] as const));
    const mine = grants.filter((g) => members.has(g.userId));
    if (mine.length !== new Set(body.ids).size) throw notFound();
    for (const m of members.values()) await this.checkTarget(orgId, me, m);
    await this.prisma.$transaction(async (tx) => {
      await tx.grant.deleteMany({ where: { id: { in: mine.map((g) => g.id) } } });
      for (const userId of new Set(mine.map((g) => g.userId))) await tx.user.update({ where: { id: userId }, data: { permVersion: { increment: 1 } } });
      for (const g of mine) {
        await this.audit.append({ actorId: me, action: "permission.revoke", resource: `user:${g.userId}`, outcome: "success", ip: req.ip, detail: { permission: g.permission, effect: g.effect, bulk: true } }, tx);
      }
    });
    return { removed: mine.length };
  }

  @Delete("grants/:id")
  @HttpCode(204)
  async revoke(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "permission.revoke", req.session.stepUpAt);
    const grant = await this.prisma.grant.findUnique({ where: { id } });
    const member = grant ? await this.prisma.membership.findFirst({ where: { orgId, userId: grant.userId } }) : null;
    if (!grant || !member) throw notFound();
    await this.checkTarget(orgId, me, member);
    await this.prisma.$transaction(async (tx) => {
      await tx.grant.delete({ where: { id } });
      await tx.user.update({ where: { id: grant.userId }, data: { permVersion: { increment: 1 } } });
      await this.audit.append(
        { actorId: me, action: "permission.revoke", resource: `user:${grant.userId}`, outcome: "success", ip: req.ip, detail: { permission: grant.permission, effect: grant.effect } },
        tx,
      );
    });
  }

  /** "Could this person do that?" with the rule trace. Read-only. */
  @Post("simulate")
  @HttpCode(200)
  async simulate(@Body(new ZodPipe(simulateSchema)) body: SimulateRequest, @Req() req: AuthedRequest) {
    const orgId = await this.access.requireOrg(req.session.userId, "permission.read");
    if (!isPermission(body.permission)) throw new BadRequestException({ code: "INVALID_PERMISSION", message: "Unknown permission" });
    const member = await this.prisma.membership.findFirst({ where: { orgId, userId: body.userId } });
    if (!member) throw notFound();
    if (body.vaultId) {
      const vault = await this.prisma.vault.findFirst({ where: { id: body.vaultId, orgId }, select: { id: true } });
      if (!vault) throw notFound();
    }
    return this.access.simulate(body.userId, body.permission, body.vaultId);
  }
}
