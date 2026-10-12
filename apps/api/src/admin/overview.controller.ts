import { Controller, Get, Inject, Req, UseGuards } from "@nestjs/common";
import { AccessService } from "../access/access.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";

/** "Online now": the app refreshes its menu every minute and the server notes a session's use at most once a minute. */
export const ONLINE_WINDOW_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/**
 * The organization in figures, for people who may see the people list: counts only, never anything from a vault.
 * Sign-in failures are added for those who may read the audit log.
 */
@Controller("admin")
@UseGuards(SessionGuard)
export class OverviewController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get("overview")
  async overview(@Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "member.read");
    const now = Date.now();
    const day = new Date(now - DAY_MS);
    // An idle session ends when it is next used, so "signed in" must ignore sessions idle longer than the timeout.
    const idleMs = this.config.SESSION_IDLE_TIMEOUT_MINUTES * 60_000;
    const online = new Date(now - (idleMs > 0 ? Math.min(ONLINE_WINDOW_MS, idleMs) : ONLINE_WINDOW_MS));

    const members = await this.prisma.membership.findMany({
      where: { orgId },
      select: {
        userId: true,
        isOwner: true,
        suspendedAt: true,
        escrowEnvelope: true,
        user: { select: { status: true, totpEnabledAt: true, temporaryPassword: { select: { expiresAt: true } }, _count: { select: { passkeys: true } } } },
      },
    });
    const ids = members.map((m) => m.userId);
    const active = members.filter((m) => !m.suspendedAt && m.user.status === "ACTIVE");
    // Online: people who can sign in (a suspended person's open tab is about to be turned away).
    const live = { userId: { in: active.map((m) => m.userId) }, revokedAt: null, expiresAt: { gt: new Date(now) } };

    const [onlineNow, today, everSigned, invitations, roles, vaults, envelopes, scopes, holdsAudit] = await Promise.all([
      this.prisma.session.groupBy({ by: ["userId"], where: { ...live, lastSeenAt: { gte: online } } }),
      this.prisma.session.groupBy({ by: ["userId"], where: { userId: { in: ids }, createdAt: { gte: day } } }),
      this.prisma.session.groupBy({ by: ["userId"], where: { userId: { in: ids } } }),
      this.prisma.invitation.findMany({ where: { kind: "ORG_INVITE", usedAt: null }, select: { expiresAt: true } }),
      this.prisma.role.findMany({ where: { orgId }, select: { id: true, key: true, name: true, _count: { select: { members: true } } }, orderBy: [{ system: "desc" }, { name: "asc" }] }),
      this.prisma.vault.findMany({ where: { kind: "STANDARD", ownerId: { in: ids } }, select: { id: true, ownerId: true } }),
      this.prisma.keyEnvelope.findMany({ where: { vault: { kind: "STANDARD", ownerId: { in: ids } } }, select: { vaultId: true, userId: true }, distinct: ["vaultId", "userId"] }),
      this.prisma.scopeKey.count({ where: { vault: { kind: "STANDARD", ownerId: { in: ids } } } }),
      this.access.holdsOrg(me, "audit.read"),
    ]);
    const owners = new Map(vaults.map((v) => [v.id, v.ownerId]));
    const memberships = envelopes.filter((e) => owners.get(e.vaultId) !== e.userId);
    const signedEver = new Set(everSigned.map((s) => s.userId));
    const has = (m: (typeof members)[number]) => ({ app: !!m.user.totpEnabledAt, passkey: m.user._count.passkeys > 0 });
    const temporary = members.flatMap((m) => (m.user.temporaryPassword ? [m.user.temporaryPassword.expiresAt.getTime()] : []));
    const signIns = holdsAudit
      ? {
          failed24h: await this.prisma.auditEvent.count({ where: { action: "auth.login", outcome: "failure", at: { gte: day } } }),
          denied24h: await this.prisma.auditEvent.count({ where: { action: "auth.login", outcome: "denied", at: { gte: day } } }),
        }
      : null;

    return {
      generatedAt: new Date(now).toISOString(),
      people: {
        total: members.length,
        active: active.length,
        notJoined: members.filter((m) => !m.suspendedAt && m.user.status === "PENDING_ACTIVATION").length,
        suspended: members.filter((m) => !!m.suspendedAt || m.user.status === "SUSPENDED").length,
        owners: members.filter((m) => m.isOwner).length,
      },
      connection: {
        onlineNow: onlineNow.length,
        signedIn24h: today.length,
        neverSignedIn: active.filter((m) => !signedEver.has(m.userId)).length,
      },
      twoStep: {
        both: active.filter((m) => has(m).app && has(m).passkey).length,
        appOnly: active.filter((m) => has(m).app && !has(m).passkey).length,
        passkeyOnly: active.filter((m) => !has(m).app && has(m).passkey).length,
        none: active.filter((m) => !has(m).app && !has(m).passkey).length,
      },
      escrowEnrolled: members.filter((m) => !!m.escrowEnvelope).length,
      invitations: { open: invitations.filter((i) => i.expiresAt.getTime() > now).length, expired: invitations.filter((i) => i.expiresAt.getTime() <= now).length },
      temporaryPasswords: { pending: temporary.filter((t) => t > now).length, expired: temporary.filter((t) => t <= now).length },
      // The Member role is everyone's: counted as the people who can sign in, like on the Roles page.
      roles: roles.map((r) => ({ id: r.id, name: r.name, members: r.key === "member" ? members.filter((m) => !m.suspendedAt).length : r._count.members })),
      content: {
        vaults: vaults.length,
        items: vaults.length ? await this.prisma.item.count({ where: { vaultId: { in: vaults.map((v) => v.id) }, deletedAt: null } }) : 0,
        sharedVaults: new Set(memberships.map((e) => e.vaultId)).size,
        vaultMemberships: memberships.length,
        folderItemShares: scopes,
      },
      signIns,
    };
  }
}
