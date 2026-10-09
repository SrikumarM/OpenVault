import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Param, Patch, Post, Put, Req, UseGuards } from "@nestjs/common";
import { PERMISSIONS } from "@pm/authorization";
import { assignRolesSchema, idSchema, roleSchema, rolePatchSchema, type AssignRolesRequest, type RolePatchRequest, type RoleRequest } from "@pm/validation";
import { Prisma } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { RequireResource, ResourceGuard } from "./resource.guard";
import { BASELINE_ROLE_KEY, roleAssignable } from "./system-roles";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const systemRole = () => new ForbiddenException({ code: "SYSTEM_ROLE", message: "Built-in roles cannot be changed" });

/**
 * Roles: named bundles of organization permissions. Everyone has the built-in Member role; administrators give others
 * more. A role can only hold what is safe to hand out (never access to vault contents), and nobody can put into a role,
 * or give to someone, more than they hold themselves.
 */
@Controller()
@UseGuards(SessionGuard, ResourceGuard)
export class RolesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  private async orgOf(userId: string): Promise<string> {
    const m = await this.prisma.membership.findFirst({ where: { userId, suspendedAt: null }, select: { orgId: true } });
    if (!m) throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "Permission denied" });
    return m.orgId;
  }

  /** Rejects permissions that cannot be in a role, and ones the editor does not hold. */
  private async checkPermissions(userId: string, permissions: string[]): Promise<void> {
    const bad = permissions.filter((p) => !roleAssignable(p));
    if (bad.length) {
      throw new BadRequestException({ code: "NOT_ASSIGNABLE", message: "Access to vault contents comes from sharing a vault, not from a role", details: { permissions: bad } });
    }
    const { permissions: held } = await this.access.orgPermissions(userId);
    const over = permissions.filter((p) => !held.has(p));
    if (over.length) {
      throw new ForbiddenException({ code: "ESCALATION", message: "You can only give permissions you hold yourself", details: { permissions: over } });
    }
  }

  private dto(r: { id: string; key: string | null; name: string; description: string | null; system: boolean; permissions: { permission: string }[]; _count: { members: number } }, everyone: number) {
    return {
      id: r.id,
      key: r.key,
      name: r.name,
      description: r.description,
      system: r.system,
      permissions: r.permissions.map((p) => p.permission).sort(),
      // The Member role applies to everyone; the others to the people they were given to.
      members: r.key === BASELINE_ROLE_KEY ? everyone : r._count.members,
    };
  }

  @Get("roles")
  @RequireResource("admin.roles")
  async list(@Req() req: AuthedRequest) {
    const orgId = await this.orgOf(req.session.userId);
    const [roles, everyone, { permissions: held }] = await Promise.all([
      this.prisma.role.findMany({ where: { orgId }, include: { permissions: true, _count: { select: { members: true } } }, orderBy: [{ system: "desc" }, { name: "asc" }] }),
      this.prisma.membership.count({ where: { orgId, suspendedAt: null } }),
      this.access.orgPermissions(req.session.userId),
    ]);
    return {
      roles: roles.map((r) => this.dto(r, everyone)),
      // Everything that may be put in a role, with its risk, and whether the caller holds it (only those can be given on).
      catalog: [...PERMISSIONS.entries()].filter(([key]) => roleAssignable(key)).map(([key, risk]) => ({ key, risk, held: held.has(key) })),
    };
  }

  @Post("roles")
  @HttpCode(201)
  @RequireResource("admin.roles.action.create")
  async create(@Body(new ZodPipe(roleSchema)) body: RoleRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.orgOf(me);
    await this.checkPermissions(me, body.permissions);
    try {
      const role = await this.prisma.$transaction(async (tx) => {
        const r = await tx.role.create({
          data: { orgId, name: body.name, description: body.description ?? null, permissions: { create: [...new Set(body.permissions)].map((permission) => ({ permission })) } },
        });
        await this.audit.append({ actorId: me, action: "role.create", resource: `role:${r.id}`, outcome: "success", ip: req.ip, detail: { permissions: body.permissions.length } }, tx);
        return r;
      });
      return { id: role.id };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new ConflictException({ code: "NAME_TAKEN", message: "A role with that name already exists" });
      throw e;
    }
  }

  @Patch("roles/:id")
  @RequireResource("admin.roles.action.update")
  async update(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(rolePatchSchema)) body: RolePatchRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.orgOf(me);
    const role = await this.prisma.role.findFirst({ where: { id, orgId } });
    if (!role) throw notFound();
    if (role.system) throw systemRole();
    if (body.permissions) await this.checkPermissions(me, body.permissions);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.role.update({ where: { id }, data: { ...(body.name !== undefined ? { name: body.name } : {}), ...(body.description !== undefined ? { description: body.description } : {}) } });
        if (body.permissions) {
          await tx.rolePermission.deleteMany({ where: { roleId: id } });
          await tx.rolePermission.createMany({ data: [...new Set(body.permissions)].map((permission) => ({ roleId: id, permission })) });
        }
        await this.bumpHolders(tx, id);
        await this.audit.append({ actorId: me, action: "role.update", resource: `role:${id}`, outcome: "success", ip: req.ip, detail: { permissions: body.permissions?.length ?? null } }, tx);
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new ConflictException({ code: "NAME_TAKEN", message: "A role with that name already exists" });
      throw e;
    }
    return { id };
  }

  @Delete("roles/:id")
  @HttpCode(200)
  @RequireResource("admin.roles.action.delete")
  async remove(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.orgOf(me);
    const role = await this.prisma.role.findFirst({ where: { id, orgId } });
    if (!role) throw notFound();
    if (role.system) throw systemRole();
    await this.prisma.$transaction(async (tx) => {
      await this.bumpHolders(tx, id);
      await tx.role.delete({ where: { id } });
      await this.audit.append({ actorId: me, action: "role.delete", resource: `role:${id}`, outcome: "success", ip: req.ip }, tx);
    });
    return { deleted: id };
  }

  /** Replaces the roles a person was given (the Member role is always there and is not part of this list). */
  @Put("members/:userId/roles")
  @RequireResource("admin.roles.action.assign")
  async assign(@Param("userId", new ZodPipe(idSchema)) userId: string, @Body(new ZodPipe(assignRolesSchema)) body: AssignRolesRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.orgOf(me);
    const target = await this.prisma.membership.findFirst({ where: { orgId, userId }, include: { roles: true } });
    if (!target) throw notFound();
    if (target.isOwner) throw new BadRequestException({ code: "OWNER_HAS_ALL", message: "Owners already have every organization permission" });

    const wanted = [...new Set(body.roleIds)];
    const roles = await this.prisma.role.findMany({ where: { orgId, id: { in: wanted } }, include: { permissions: true } });
    if (roles.length !== wanted.length) throw notFound();
    if (roles.some((r) => r.key === BASELINE_ROLE_KEY)) throw new BadRequestException({ code: "BASELINE_ROLE", message: "Everyone has the Member role already" });

    // Giving a role someone does not have yet must not hand out more than the giver holds.
    const had = new Set(target.roles.map((r) => r.roleId));
    const added = roles.filter((r) => !had.has(r.id));
    if (added.length) await this.checkPermissions(me, [...new Set(added.flatMap((r) => r.permissions.map((p) => p.permission)))]);
    if (userId === me && added.length) throw new ForbiddenException({ code: "SELF_ESCALATION", message: "You cannot give yourself more roles" });

    await this.prisma.$transaction(async (tx) => {
      await tx.memberRole.deleteMany({ where: { membershipId: target.id } });
      if (wanted.length) await tx.memberRole.createMany({ data: wanted.map((roleId) => ({ membershipId: target.id, roleId })) });
      await tx.user.update({ where: { id: userId }, data: { permVersion: { increment: 1 } } });
      await this.audit.append({ actorId: me, action: "role.assign", resource: `user:${userId}`, outcome: "success", ip: req.ip, detail: { roles: roles.map((r) => r.name) } }, tx);
    });
    return { userId, roleIds: wanted };
  }

  /** People holding a role see a new menu next time they ask, so bump their version. */
  private async bumpHolders(tx: Prisma.TransactionClient, roleId: string): Promise<void> {
    const holders = await tx.memberRole.findMany({ where: { roleId }, select: { membership: { select: { userId: true } } } });
    const ids = holders.map((h) => h.membership.userId);
    if (ids.length) await tx.user.updateMany({ where: { id: { in: ids } }, data: { permVersion: { increment: 1 } } });
  }
}
