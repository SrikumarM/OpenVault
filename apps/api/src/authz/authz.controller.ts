import {
  BadRequestException,
  Body,
  Controller,
  Delete,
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
import {
  grantSchema,
  grantsQuerySchema,
  idSchema,
  simulateSchema,
  type GrantRequest,
  type GrantsQuery,
  type SimulateRequest,
} from "@pm/validation";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";

/** Vault content permissions are never handed out by administrators: they come from sharing, which needs a key envelope. */
const VAULT_PREFIXES = ["vault.", "folder.", "item.", "custom_field.", "sharing.", "export."];
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

@Controller("authz")
@UseGuards(SessionGuard)
export class AuthzController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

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
    const isVaultPermission = VAULT_PREFIXES.some((p) => body.permission.startsWith(p));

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

  @Delete("grants/:id")
  @HttpCode(204)
  async revoke(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "permission.revoke", req.session.stepUpAt);
    const grant = await this.prisma.grant.findUnique({ where: { id } });
    const member = grant ? await this.prisma.membership.findFirst({ where: { orgId, userId: grant.userId } }) : null;
    if (!grant || !member) throw notFound();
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
