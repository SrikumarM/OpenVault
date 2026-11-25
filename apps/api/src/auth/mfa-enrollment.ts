import { createHash, randomBytes } from "node:crypto";
import { BadRequestException, HttpException, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import type { User } from "@prisma/client";
import { AuditService } from "../audit/audit.service";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { notify } from "../notifications/notifications";
import { base32, newBackupCodes, newTotpSecret, openSecret, otpauthUri, sealSecret, verifyTotp } from "./totp";

const TICKET_TTL_SECONDS = 15 * 60;
const ISSUER = "Open Vault";
const key = (ticket: string) => `mfa-enroll:${createHash("sha256").update(ticket).digest("hex")}`;

/**
 * Two-step verification set up at sign-in, for people who do not have it yet when the organization requires it.
 *
 * After the password is verified, no session is started. The person gets a short-lived ticket (it proves the password
 * was right a moment ago) and the secret for their authenticator app. Only a valid code from the app, sent with the
 * ticket, turns two-step verification on and starts the session. The pending secret is kept until then, so signing in
 * again shows the same QR code instead of a new one.
 */
@Injectable()
export class MfaEnrollmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async issue(user: User): Promise<{ ticket: string; secret: string; otpauthUri: string }> {
    // never replace the secret of an app already in use: the person's codes would stop working
    if (user.totpEnabledAt) throw new BadRequestException({ code: "MFA_NOT_PENDING", message: "Two-step verification is already set up. Sign in again." });
    let secret: Uint8Array;
    if (user.totpSecretEnc && !user.totpEnabledAt) {
      secret = openSecret(this.config.AUDIT_HMAC_KEY, user.id, user.totpSecretEnc);
    } else {
      secret = newTotpSecret();
      await this.prisma.user.update({ where: { id: user.id }, data: { totpSecretEnc: sealSecret(this.config.AUDIT_HMAC_KEY, user.id, secret), totpLastStep: null } });
    }
    const ticket = randomBytes(32).toString("base64url");
    await this.redis.client.set(key(ticket), user.id, "EX", TICKET_TTL_SECONDS);
    return { ticket, secret: base32(secret), otpauthUri: otpauthUri(ISSUER, user.email, secret) };
  }

  /** Checks the ticket and the first code; on success two-step verification is on and backup codes are returned. */
  async complete(ticket: string, code: string, ip: string | undefined): Promise<{ user: User; backupCodes: string[] }> {
    const userId = await this.redis.client.get(key(ticket));
    if (!userId) throw new UnauthorizedException({ code: "ENROLLMENT_EXPIRED", message: "This sign-in has expired. Sign in again." });
    if (!(await this.redis.allow(`mfa:${userId}`, 10, 300))) throw new HttpException({ code: "RATE_LIMITED", message: "Too many requests" }, 429);
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.status !== "ACTIVE") throw new UnauthorizedException({ code: "ENROLLMENT_EXPIRED", message: "This sign-in has expired. Sign in again." });
    if (user.totpEnabledAt || !user.totpSecretEnc) throw new BadRequestException({ code: "MFA_NOT_PENDING", message: "Two-step verification is already set up. Sign in again." });
    const step = verifyTotp(openSecret(this.config.AUDIT_HMAC_KEY, user.id, user.totpSecretEnc), code, null);
    if (step === null) {
      await this.audit.append({ actorId: user.id, action: "auth.mfa_enable", outcome: "failure", ip, detail: { at: "sign-in" } });
      throw new UnauthorizedException({ code: "INVALID_CODE", message: "That code is not right. Check the time on your phone and try the newest code." });
    }
    // Spend the ticket only now: a mistyped code can be corrected without signing in again. Only one request spends it.
    if ((await this.redis.client.del(key(ticket))) !== 1) throw new UnauthorizedException({ code: "ENROLLMENT_EXPIRED", message: "This sign-in has expired. Sign in again." });
    const { codes, hashes } = newBackupCodes();
    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.user.update({ where: { id: user.id }, data: { totpEnabledAt: new Date(), totpLastStep: step, backupCodeHashes: hashes } });
      await notify(tx, user.id, "security.mfa_enabled");
      await this.audit.append({ actorId: user.id, action: "auth.mfa_enable", outcome: "success", ip, detail: { at: "sign-in" } }, tx);
      return u;
    });
    return { user: updated, backupCodes: codes };
  }
}
