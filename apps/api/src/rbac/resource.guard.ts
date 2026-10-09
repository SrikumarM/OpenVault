import { CanActivate, ExecutionContext, ForbiddenException, Injectable, NotFoundException, SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { AccessService } from "../access/access.service";
import type { AuthedRequest } from "../auth/guards";
import { PrismaService } from "../common/prisma.service";

const KEY = "pm:resource";

/**
 * Protects a route by the key of a node in the menu tree, e.g. `@RequireResource("admin.roles.action.create")`. The key
 * is looked up in the database and checked with the permission that node names, so the menu a person sees and what the
 * server lets them do come from the same place. Use it together with `SessionGuard`.
 */
export const RequireResource = (key: string) => SetMetadata(KEY, key);

@Injectable()
export class ResourceGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const key = this.reflector.getAllAndOverride<string | undefined>(KEY, [ctx.getHandler(), ctx.getClass()]);
    if (!key) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest & { params: Record<string, string> }>();
    const node = await this.prisma.resource.findUnique({ where: { key } });
    if (!node || !node.active) throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "Permission denied" });
    if (!node.permission) return true;
    if (node.scope === "VAULT") {
      const vaultId = req.params.vaultId ?? req.params.id;
      if (!vaultId) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
      await this.access.require(req.session.userId, vaultId, node.permission);
    } else {
      await this.access.requireOrg(req.session.userId, node.permission, req.session.stepUpAt);
    }
    return true;
  }
}
