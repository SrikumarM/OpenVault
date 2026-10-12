import type { PrismaService } from "../common/prisma.service";

/**
 * People in an organization as the Users page and Your account show them: sign-in status, never anything from their
 * vaults. `only` limits it to one person (Your account asks for yourself).
 */
/**
 * `idleMinutes`: sessions unused for longer are counted as ended (an idle session is only ended when it is next used, so
 * it would otherwise still look signed in).
 */
export async function memberRows(prisma: PrismaService, orgId: string, me: string, only?: string, idleMinutes = 0) {
  const rows = await prisma.membership.findMany({
    where: { orgId, ...(only ? { userId: only } : {}) },
    orderBy: { user: { createdAt: "asc" } },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          status: true,
          createdAt: true,
          totpEnabledAt: true,
          backupCodeHashes: true,
          temporaryPassword: { select: { expiresAt: true, mustChange: true } },
          _count: { select: { passkeys: true } },
        },
      },
      roles: { include: { role: { select: { id: true, name: true } } } },
    },
  });
  const ids = rows.map((r) => r.userId);
  const now = new Date();
  const [live, last, owned, activations] = await Promise.all([
    prisma.session.groupBy({
      by: ["userId"],
      where: { userId: { in: ids }, revokedAt: null, expiresAt: { gt: now }, ...(idleMinutes > 0 ? { lastSeenAt: { gt: new Date(now.getTime() - idleMinutes * 60_000) } } : {}) },
      _count: { _all: true },
    }),
    prisma.session.groupBy({ by: ["userId"], where: { userId: { in: ids } }, _max: { createdAt: true } }),
    prisma.vault.groupBy({ by: ["ownerId"], where: { ownerId: { in: ids }, kind: "STANDARD" }, _count: { _all: true } }),
    prisma.invitation.findMany({ where: { kind: "ACCOUNT_ACTIVATION", usedAt: null, email: { in: rows.map((r) => r.user.email) } }, select: { email: true, expiresAt: true } }),
  ]);
  const liveBy = new Map(live.map((x) => [x.userId, x._count._all] as const));
  const lastBy = new Map(last.map((x) => [x.userId, x._max.createdAt?.toISOString() ?? null] as const));
  const vaultsBy = new Map(owned.map((x) => [x.ownerId!, x._count._all] as const));
  const activationBy = new Map(activations.map((a) => [a.email, a.expiresAt.toISOString()] as const));
  return rows.map((m) => ({
    userId: m.userId,
    email: m.user.email,
    status: m.suspendedAt ? ("SUSPENDED" as const) : m.user.status,
    owner: m.isOwner,
    you: m.userId === me,
    createdAt: m.user.createdAt.toISOString(),
    roles: m.roles.map((r) => ({ id: r.role.id, name: r.role.name })),
    mfa: { totp: !!m.user.totpEnabledAt, backupCodesLeft: Array.isArray(m.user.backupCodeHashes) ? m.user.backupCodeHashes.length : 0, passkeys: m.user._count.passkeys },
    sessions: liveBy.get(m.userId) ?? 0,
    lastSignInAt: lastBy.get(m.userId) ?? null,
    vaults: vaultsBy.get(m.userId) ?? 0,
    escrowEnrolled: !!m.escrowEnvelope,
    activationExpiresAt: activationBy.get(m.user.email) ?? null,
    // Created with a temporary password and not signed in yet.
    temporaryPassword: m.user.temporaryPassword ? { expiresAt: m.user.temporaryPassword.expiresAt.toISOString(), mustChange: m.user.temporaryPassword.mustChange } : null,
  }));
}
