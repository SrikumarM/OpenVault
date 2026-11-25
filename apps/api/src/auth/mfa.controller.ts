import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, HttpException, Inject, Post, Req, UnauthorizedException, UseGuards } from "@nestjs/common";
import { mfaCodeSchema, type MfaCodeRequest } from "@pm/validation";
import { Prisma } from "@prisma/client";
import { AuditService } from "../audit/audit.service";
import { notify } from "../notifications/notifications";

import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { AuthedRequest, SessionGuard } from "./guards";
import { AccessService, STEP_UP_WINDOW_SECONDS } from "../access/access.service";
import { hashBackupCode, newBackupCodes, newTotpSecret, openSecret, otpauthUri, base32, sealSecret, verifyTotp } from "./totp";

const bad = () => new UnauthorizedException({ code: "INVALID_CODE", message: "Invalid code" });

/** Result of checking a second-factor code at login. */
export async function checkSecondFactor(
  prisma: PrismaService,
  config: AppConfig,
  user: { id: string; totpEnabledAt: Date | null; totpSecretEnc: Uint8Array | null; totpLastStep: number | null; backupCodeHashes: unknown },
  code: string,
): Promise<boolean> {
  // A secret that is only pending (setup started, never confirmed) is not a second factor, and neither are its codes.
  if (!user.totpEnabledAt) return false;
  if (user.totpSecretEnc) {
    const step = verifyTotp(openSecret(config.AUDIT_HMAC_KEY, user.id, user.totpSecretEnc), code, user.totpLastStep);
    if (step !== null) {
      // Conditional update: two concurrent logins cannot both spend the same step.
      const r = await prisma.user.updateMany({
        where: { id: user.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
        data: { totpLastStep: step },
      });
      return r.count === 1;
    }
  }
  const hashes = Array.isArray(user.backupCodeHashes) ? (user.backupCodeHashes as string[]) : [];
  const h = hashBackupCode(code);
  if (hashes.includes(h)) {
    const r = await prisma.user.updateMany({
      where: { id: user.id, backupCodeHashes: { equals: hashes } },
      data: { backupCodeHashes: hashes.filter((x) => x !== h) },
    });
    return r.count === 1;
  }
  return false;
}

/**
 * Your own authenticator app (own scope, `account.mfa.manage`). The setup that two-step verification forces at sign-in
 * is not this: it runs before there is a session (`POST /auth/mfa/enroll`), so a person whose organization took this
 * permission away can still always complete it. An administrator resets someone's app with `member.reset_mfa`.
 */
@Controller("auth/mfa")
@UseGuards(SessionGuard)
export class MfaController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly access: AccessService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private requireStepUp(req: AuthedRequest): void {
    const at = req.session.stepUpAt;
    if (!at || Date.now() - at.getTime() > STEP_UP_WINDOW_SECONDS * 1000) {
      throw new ForbiddenException({ code: "STEP_UP_REQUIRED", message: "Re-enter your password to continue" });
    }
  }

  @Get()
  async status(@Req() req: AuthedRequest) {
    const u = req.session.user;
    return {
      enabled: !!u.totpEnabledAt,
      backupCodesLeft: Array.isArray(u.backupCodeHashes) ? u.backupCodeHashes.length : 0,
    };
  }

  /** Starts enrolment: a new secret is stored but not active until a valid code proves the app has it. */
  @Post("setup")
  @HttpCode(200)
  async setup(@Req() req: AuthedRequest) {
    await this.access.requireSelf(req.session.userId, "account.mfa.manage");
    this.requireStepUp(req);
    const u = req.session.user;
    if (u.totpEnabledAt) throw new BadRequestException({ code: "MFA_ALREADY_ENABLED", message: "Two-step verification is already on" });
    const secret = newTotpSecret();
    // conditional: an enable finishing meanwhile keeps the secret the person's app now uses
    const { count } = await this.prisma.user.updateMany({ where: { id: u.id, totpEnabledAt: null }, data: { totpSecretEnc: sealSecret(this.config.AUDIT_HMAC_KEY, u.id, secret), totpLastStep: null } });
    if (count !== 1) throw new BadRequestException({ code: "MFA_ALREADY_ENABLED", message: "Two-step verification is already on" });
    return { secret: base32(secret), otpauthUri: otpauthUri("Open Vault", u.email, secret) };
  }

  @Post("enable")
  @HttpCode(200)
  async enable(@Body(new ZodPipe(mfaCodeSchema)) body: MfaCodeRequest, @Req() req: AuthedRequest) {
    await this.access.requireSelf(req.session.userId, "account.mfa.manage");
    const u = req.session.user;
    if (!(await this.redis.allow(`mfa:${u.id}`, 10, 300))) throw new HttpException({ code: "RATE_LIMITED", message: "Too many requests" }, 429);
    if (u.totpEnabledAt || !u.totpSecretEnc) throw new BadRequestException({ code: "MFA_NOT_PENDING", message: "Start setup first" });
    const step = verifyTotp(openSecret(this.config.AUDIT_HMAC_KEY, u.id, u.totpSecretEnc), body.code, null);
    if (step === null) throw bad();
    const { codes, hashes } = newBackupCodes();
    await this.prisma.$transaction(async (tx) => {
      // only the pending secret this code was checked against, once: a second enable would hand out backup codes that do not work
      const { count } = await tx.user.updateMany({ where: { id: u.id, totpEnabledAt: null, totpSecretEnc: u.totpSecretEnc }, data: { totpEnabledAt: new Date(), totpLastStep: step, backupCodeHashes: hashes } });
      if (count !== 1) throw new BadRequestException({ code: "MFA_NOT_PENDING", message: "Start setup first" });
      await notify(tx, u.id, "security.mfa_enabled");
      await this.audit.append({ actorId: u.id, action: "auth.mfa_enable", outcome: "success", ip: req.ip }, tx);
    });
    return { backupCodes: codes };
  }

  @Post("disable")
  @HttpCode(204)
  async disable(@Body(new ZodPipe(mfaCodeSchema)) body: MfaCodeRequest, @Req() req: AuthedRequest): Promise<void> {
    await this.access.requireSelf(req.session.userId, "account.mfa.manage");
    this.requireStepUp(req);
    const u = req.session.user;
    if (!(await this.redis.allow(`mfa:${u.id}`, 10, 300))) throw new HttpException({ code: "RATE_LIMITED", message: "Too many requests" }, 429);
    // Where two-step verification is required, the authenticator app can only go if a passkey still covers it.
    if (this.config.MFA_REQUIRED && (await this.prisma.webAuthnCredential.count({ where: { userId: u.id } })) === 0) {
      throw new ConflictException({ code: "MFA_REQUIRED_BY_POLICY", message: "Two-step verification is required here. Add a passkey before turning the authenticator app off." });
    }
    if (!u.totpEnabledAt || !(await checkSecondFactor(this.prisma, this.config, u, body.code))) throw bad();
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: u.id }, data: { totpEnabledAt: null, totpSecretEnc: null, totpLastStep: null, backupCodeHashes: Prisma.DbNull } });
      await notify(tx, u.id, "security.mfa_disabled");
      await tx.trustedBrowser.deleteMany({ where: { userId: u.id } });
      await this.audit.append({ actorId: u.id, action: "auth.mfa_disable", outcome: "success", ip: req.ip }, tx);
    });
  }
}
