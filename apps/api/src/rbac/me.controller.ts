import { Controller, Get, Query, Req, UseGuards } from "@nestjs/common";
import { manifestQuerySchema, type ManifestQuery } from "@pm/validation";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { RbacService } from "./rbac.service";

@Controller("me")
@UseGuards(SessionGuard)
export class MeController {
  constructor(private readonly rbac: RbacService) {}

  /** The menus, tabs and actions this person may use, from the roles and grants they hold. */
  @Get("manifest")
  manifest(@Query(new ZodPipe(manifestQuerySchema)) q: ManifestQuery, @Req() req: AuthedRequest) {
    return this.rbac.manifest(req.session.userId, q.vaultId);
  }
}
