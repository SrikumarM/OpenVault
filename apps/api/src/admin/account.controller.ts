import { Controller, ForbiddenException, Get, Inject, Query, Req, UseGuards } from "@nestjs/common";
import { auditQuerySchema, type AuditQuery } from "@pm/validation";
import { AccessService } from "../access/access.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { memberRows } from "./member-rows";
import { SettingsService } from "../settings/settings.service";

/**
 * Your account: the own-scope side of Administration → Users. Everything here is about the signed-in person and takes
 * no user id. The changes themselves go through the routes that already act on the session's user (passkeys, two-step
 * verification, sessions, password, escrow), each behind its self-service permission.
 */
@Controller("account")
@UseGuards(SessionGuard)
export class AccountController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly settings: SettingsService,
  ) {}

  /** The same row the Users page shows for you, plus the organization rules that decide what you can change. */
  @Get()
  async summary(@Req() req: AuthedRequest) {
    const me = req.session.userId;
    const m = await this.prisma.membership.findFirst({ where: { userId: me, suspendedAt: null }, include: { org: { select: { escrowPublicKey: true } } } });
    if (!m) throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "Permission denied" });
    const [row] = await memberRows(this.prisma, m.orgId, me, me, (await this.settings.get<number>("retention.session_idle_minutes")));
    return {
      user: row,
      policy: { mfaRequired: this.config.MFA_REQUIRED, escrowEnabled: !!m.org.escrowPublicKey },
    };
  }

  /**
   * Your activity: what you did, and what was done to your account by someone else (an administrator resetting your
   * two-step verification, changing your roles). The organization-wide log needs `audit.read`; this needs only
   * `account.activity.read`.
   */
  @Get("activity")
  async activity(@Query(new ZodPipe(auditQuerySchema)) q: AuditQuery, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    await this.access.requireSelf(me, "account.activity.read");
    const limit = Math.min(q.limit, 100);
    const rows = await this.prisma.auditEvent.findMany({
      where: {
        OR: [{ actorId: me }, { resource: `user:${me}` }],
        ...(q.before ? { seq: { lt: BigInt(q.before) } } : {}),
        ...(q.action ? { action: { startsWith: q.action } } : {}),
        ...(q.outcome ? { outcome: q.outcome } : {}),
      },
      orderBy: { seq: "desc" },
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const others = [...new Set(page.map((r) => r.actorId).filter((x): x is string => !!x && x !== me))];
    const email = new Map((await this.prisma.user.findMany({ where: { id: { in: others } }, select: { id: true, email: true } })).map((u) => [u.id, u.email]));
    return {
      events: page.map((r) => ({
        seq: r.seq.toString(),
        at: r.at.toISOString(),
        action: r.action,
        outcome: r.outcome,
        ip: r.ip,
        // Who did it: you, or the person who acted on your account.
        by: r.actorId === me ? null : r.actorId ? (email.get(r.actorId) ?? "someone who has left") : "the system",
      })),
      hasMore: rows.length > limit,
    };
  }
}
