import { hash } from "@node-rs/argon2";
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Req, UseGuards } from "@nestjs/common";
import {
  escrowEnableSchema,
  escrowEnrollSchema,
  escrowResetSchema,
  idSchema,
  type EscrowEnableRequest,
  type EscrowEnrollRequest,
  type EscrowResetRequest,
} from "@pm/validation";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { notify } from "../notifications/notifications";
import { AuthedRequest, SessionGuard } from "./guards";
import { unb64 } from "./key-material";

const b64 = (x: Uint8Array | null): string | null => (x ? Buffer.from(x).toString("base64url") : null);
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

/**
 * Optional organization recovery escrow.
 *
 * This deliberately weakens zero-knowledge for members who opt in. The server still never sees an Account Key:
 * members seal their own copy to the organization's Escrow Key in their browser, and the private Escrow Key is held
 * offline by an administrator. Everything an administrator can do with it is step-up protected, audited and
 * announced to the affected member. See docs/BACKUP-RECOVERY.md.
 */
@Controller("escrow")
@UseGuards(SessionGuard)
export class EscrowController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  private async myMembership(userId: string) {
    const m = await this.prisma.membership.findFirst({ where: { userId, suspendedAt: null }, include: { org: true } });
    if (!m) throw notFound();
    return m;
  }

  /** What every member can see: whether escrow is on, the key fingerprint to verify out of band, and their own state. */
  @Get()
  async status(@Req() req: AuthedRequest) {
    const m = await this.myMembership(req.session.userId);
    const on = !!m.org.escrowPublicKey;
    return {
      orgId: m.orgId,
      enabled: on,
      publicKey: on ? b64(m.org.escrowPublicKey) : null,
      fingerprint: m.org.escrowFingerprint,
      enabledAt: m.org.escrowEnabledAt?.toISOString() ?? null,
      enrolled: !!m.escrowEnvelope,
    };
  }

  @Post("enable")
  @HttpCode(204)
  async enable(@Body(new ZodPipe(escrowEnableSchema)) body: EscrowEnableRequest, @Req() req: AuthedRequest): Promise<void> {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "escrow.manage", req.session.stepUpAt);
    const org = await this.prisma.organization.findUniqueOrThrow({ where: { id: orgId } });
    if (org.escrowPublicKey) throw new ConflictException({ code: "ESCROW_ALREADY_ENABLED", message: "Escrow is already enabled" });
    await this.prisma.$transaction(async (tx) => {
      // conditional: of two administrators enabling at once, the second must not replace the key members enrol to
      const { count } = await tx.organization.updateMany({
        where: { id: orgId, escrowPublicKey: null },
        data: { escrowPublicKey: unb64(body.publicKey), escrowFingerprint: body.fingerprint, escrowEnabledAt: new Date() },
      });
      if (count !== 1) throw new ConflictException({ code: "ESCROW_ALREADY_ENABLED", message: "Escrow is already enabled" });
      for (const m of await tx.membership.findMany({ where: { orgId, suspendedAt: null }, select: { userId: true } })) {
        await notify(tx, m.userId, "escrow.enabled", { fingerprint: body.fingerprint });
      }
      await this.audit.append({ actorId: me, action: "escrow.enable", resource: orgId, outcome: "success", ip: req.ip }, tx);
    });
  }

  /** Turning escrow off destroys every enrolled copy. */
  @Post("disable")
  @HttpCode(204)
  async disable(@Req() req: AuthedRequest): Promise<void> {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "escrow.manage", req.session.stepUpAt);
    await this.prisma.$transaction(async (tx) => {
      await tx.organization.update({ where: { id: orgId }, data: { escrowPublicKey: null, escrowFingerprint: null, escrowEnabledAt: null } });
      await tx.membership.updateMany({ where: { orgId }, data: { escrowEnvelope: null, escrowEnrolledAt: null } });
      for (const m of await tx.membership.findMany({ where: { orgId, suspendedAt: null }, select: { userId: true } })) {
        await notify(tx, m.userId, "escrow.disabled");
      }
      await this.audit.append({ actorId: me, action: "escrow.disable", resource: orgId, outcome: "success", ip: req.ip }, tx);
    });
  }

  /** The member consents by sending their own sealed copy. Nobody can enrol someone else. */
  @Post("enroll")
  @HttpCode(204)
  async enroll(@Body(new ZodPipe(escrowEnrollSchema)) body: EscrowEnrollRequest, @Req() req: AuthedRequest): Promise<void> {
    const me = req.session.userId;
    await this.access.requireSelf(me, "account.escrow.enroll");
    const m = await this.myMembership(me);
    if (!m.org.escrowPublicKey) throw new ConflictException({ code: "ESCROW_DISABLED", message: "Escrow is not enabled" });
    await this.prisma.$transaction(async (tx) => {
      await tx.membership.update({ where: { id: m.id }, data: { escrowEnvelope: unb64(body.envelope), escrowEnrolledAt: new Date() } });
      await notify(tx, me, "escrow.enrolled");
      await this.audit.append({ actorId: me, action: "escrow.enroll", resource: m.orgId, outcome: "success", ip: req.ip }, tx);
    });
  }

  @Delete("enroll")
  @HttpCode(204)
  async withdraw(@Req() req: AuthedRequest): Promise<void> {
    const me = req.session.userId;
    await this.access.requireSelf(me, "account.escrow.enroll");
    const m = await this.myMembership(me);
    await this.prisma.$transaction(async (tx) => {
      await tx.membership.update({ where: { id: m.id }, data: { escrowEnvelope: null, escrowEnrolledAt: null } });
      await notify(tx, me, "escrow.withdrawn");
      await this.audit.append({ actorId: me, action: "escrow.withdraw", resource: m.orgId, outcome: "success", ip: req.ip }, tx);
    });
  }

  /** Who is enrolled. Never returns envelopes. */
  @Get("members")
  async members(@Req() req: AuthedRequest) {
    const orgId = await this.access.requireOrg(req.session.userId, "escrow.recover_member", req.session.stepUpAt);
    const rows = await this.prisma.membership.findMany({ where: { orgId }, include: { user: { select: { id: true, email: true } } } });
    return {
      members: rows.map((m) => ({ userId: m.userId, email: m.user.email, enrolled: !!m.escrowEnvelope, enrolledAt: m.escrowEnrolledAt?.toISOString() ?? null })),
    };
  }

  private async target(orgId: string, actor: string, userId: string) {
    if (!idSchema.safeParse(userId).success) throw notFound();
    if (userId === actor) throw new BadRequestException({ code: "NOT_SELF", message: "Use your own Recovery Key for your own account" });
    const m = await this.prisma.membership.findFirst({ where: { orgId, userId } });
    if (!m || !m.escrowEnvelope) throw notFound();
    return m;
  }

  /** Step 1 (administrator, in the browser): fetch the member's sealed copy. Every read is audited. */
  @Get("members/:userId/envelope")
  async envelope(@Param("userId") userId: string, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "escrow.recover_member", req.session.stepUpAt);
    const m = await this.target(orgId, me, userId);
    await this.audit.append({ actorId: me, action: "escrow.envelope_read", resource: userId, outcome: "success", ip: req.ip });
    return { orgId, envelope: b64(m.escrowEnvelope) };
  }

  /**
   * Step 2: the administrator opened the copy with the Escrow Key and sends back a fresh Recovery Key envelope.
   * They hand the Recovery Key to the member, who then sets their own master password on the normal recovery page.
   * The previous Recovery Key stops working.
   */
  @Post("members/:userId/recovery")
  @HttpCode(204)
  async issue(@Param("userId") userId: string, @Body(new ZodPipe(escrowResetSchema)) body: EscrowResetRequest, @Req() req: AuthedRequest): Promise<void> {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "escrow.recover_member", req.session.stepUpAt);
    const m = await this.target(orgId, me, userId);
    const recoveryAuthHash = await hash(body.recoveryAuthKey);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: m.userId }, data: { recoveryEnvelope: unb64(body.recoveryEnvelope), recoveryAuthHash } });
      await notify(tx, m.userId, "escrow.recovery_issued");
      await this.audit.append({ actorId: me, action: "escrow.recovery_issue", resource: userId, outcome: "success", ip: req.ip }, tx);
    });
  }
}
