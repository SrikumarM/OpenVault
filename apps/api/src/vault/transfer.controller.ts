import { Body, Controller, ForbiddenException, HttpCode, Param, Post, Req, UseGuards } from "@nestjs/common";
import { idSchema, transferEventSchema, type TransferEventRequest } from "@pm/validation";
import { AccessService, STEP_UP_WINDOW_SECONDS } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";

const REQUIRED = {
  export_encrypted: "export.encrypted",
  export_plaintext: "export.plaintext",
  import: "item.create",
} as const;

/**
 * Import and export happen in the browser because only the browser holds the keys. The client reports
 * each one here first; the server checks permission (and a fresh password check for plaintext) and
 * writes the audit record. This is client-reported: it records honest use and gates the UI, it cannot
 * stop a user who already holds decrypted data from copying it.
 */
@Controller()
@UseGuards(SessionGuard)
export class TransferController {
  constructor(
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  @Post("vaults/:id/transfers")
  @HttpCode(204)
  async record(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(transferEventSchema)) body: TransferEventRequest,
    @Req() req: AuthedRequest,
  ): Promise<void> {
    await this.access.require(req.session.userId, id, "vault.read");
    await this.access.require(req.session.userId, id, REQUIRED[body.kind]);
    if (body.kind === "export_plaintext") {
      const at = req.session.stepUpAt;
      if (!at || Date.now() - at.getTime() > STEP_UP_WINDOW_SECONDS * 1000) {
        throw new ForbiddenException({ code: "STEP_UP_REQUIRED", message: "Re-enter your password to continue" });
      }
    }
    await this.audit.append({
      actorId: req.session.userId,
      action: `transfer.${body.kind}`,
      resource: `vault:${id}`,
      outcome: "success",
      ip: req.ip,
      detail: { count: body.count },
    });
  }
}
