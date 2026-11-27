import { createHash, randomBytes } from "node:crypto";
import { BadRequestException, ForbiddenException, Injectable, UnauthorizedException } from "@nestjs/common";
import { verify } from "@node-rs/argon2";
import type { FirstSignInRequest } from "@pm/validation";
import type { TemporaryPassword } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { keyColumns } from "./key-material";

const TICKET_TTL_SECONDS = 15 * 60;
/** How long a temporary password works before an administrator has to set a new one. */
export const TEMPORARY_PASSWORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const key = (ticket: string) => `first-sign-in:${createHash("sha256").update(ticket).digest("hex")}`;
const expired = () => new UnauthorizedException({ code: "SETUP_EXPIRED", message: "This sign-in has expired. Sign in again with your temporary password." });

/** Sign-in details whose issuer could not give the account the access it now holds (AccessService.mayHandOver). */
export const notTrusted = () =>
  new ForbiddenException({ code: "CREDENTIAL_NOT_TRUSTED", message: "Your account has access these sign-in details cannot unlock. Ask an administrator who can give you that access to set new sign-in details." });

/** A temporary password that still works: not used, not past its date. */
export const live = (t: TemporaryPassword | null | undefined): t is TemporaryPassword => !!t && t.expiresAt > new Date();

/**
 * Signing in for the first time with a temporary password an administrator set (the way cloud consoles create users).
 *
 * The temporary password only proves who is signing in. It never protects data: the account has no keys yet. After it
 * is verified there is no session, only a short-lived ticket. With it, the person's own browser sends the key material
 * it just created, from a password of their own when the administrator required that (the server checks it is not the
 * temporary one again). The account becomes active, the temporary password is gone, and the person signs in normally,
 * which is also where two-step verification is set up if the organization requires it.
 */
@Injectable()
export class FirstSignInService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly access: AccessService,
  ) {}

  async issue(userId: string): Promise<string> {
    const ticket = randomBytes(32).toString("base64url");
    await this.redis.client.set(key(ticket), userId, "EX", TICKET_TTL_SECONDS);
    return ticket;
  }

  async complete(body: FirstSignInRequest, ip: string | undefined): Promise<{ userId: string }> {
    const userId = await this.redis.client.get(key(body.ticket));
    if (!userId) throw expired();
    const [user, temp] = await Promise.all([this.prisma.user.findUnique({ where: { id: userId } }), this.prisma.temporaryPassword.findUnique({ where: { userId } })]);
    if (!user || user.status !== "PENDING_ACTIVATION" || !live(temp)) throw expired();
    if (!(await this.access.mayHandOver(temp.createdBy, userId))) throw notTrusted();
    if (temp.mustChange) {
      if (!body.reuseCheck) throw new BadRequestException({ code: "PASSWORD_CHANGE_REQUIRED", message: "Choose a password of your own" });
      if (await verify(temp.authHash, body.reuseCheck)) {
        throw new BadRequestException({ code: "PASSWORD_REUSED", message: "Choose a password different from the temporary one" });
      }
    }
    const columns = await keyColumns(body);
    // Spend the ticket only now: a refused password can be corrected without signing in again.
    await this.redis.client.del(key(body.ticket));
    await this.prisma.$transaction(async (tx) => {
      // Single use: only one request removes the temporary password.
      const { count } = await tx.temporaryPassword.deleteMany({ where: { userId, expiresAt: { gt: new Date() } } });
      if (count !== 1) throw expired();
      await tx.user.update({ where: { id: userId }, data: { status: "ACTIVE", ...columns } });
      // An activation link sent earlier is no longer needed.
      await tx.invitation.updateMany({ where: { kind: "ACCOUNT_ACTIVATION", email: user.email, usedAt: null }, data: { usedAt: new Date() } });
      await this.audit.append(
        { actorId: userId, action: "auth.register.activate", outcome: "success", ip, detail: { via: "temporary_password", ownPassword: temp.mustChange } },
        tx,
      );
    });
    return { userId };
  }
}
