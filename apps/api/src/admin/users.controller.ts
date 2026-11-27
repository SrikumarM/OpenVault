import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Param, Post, Req, UseGuards } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import { idSchema, temporaryPasswordSchema, type TemporaryPasswordRequest } from "@pm/validation";
import { Prisma } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { TEMPORARY_PASSWORD_TTL_MS } from "../auth/first-sign-in";
import { INVITE_TTL_MS, newToken } from "../auth/key-material";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { MailService } from "../mail/mail.service";
import { notify } from "../notifications/notifications";
import { invitedRoles, shownTo } from "../registration/registration.controller";
import { memberRows, onlineSince } from "./member-rows";
import { SettingsService } from "../settings/settings.service";
import { SignInLimits } from "../auth/sign-in-limits";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const cannotHandOver = () =>
  new ForbiddenException({ code: "ESCALATION", message: "This person has access you cannot give, so only an administrator who can give it may set their sign-in details" });

/**
 * People in the organization, for administrators. What is possible here is what the server can do without reading
 * anyone's data: see each person's sign-in status, reset their two-step verification or passkeys (they set them up again
 * at their next sign-in), sign them out everywhere, suspend or reactivate them, renew links for people who have not
 * finished joining, and remove them. A password cannot be reset by anyone but its owner: the server never knows it
 * (see the Recovery Key and recovery escrow). Every change needs the administrator's password again and is audited.
 */
@Controller("admin")
@UseGuards(SessionGuard)
export class UsersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
    private readonly limits: SignInLimits,
  ) {}

  @Get("users")
  async list(@Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "member.read");
    const [users, invites] = await Promise.all([
      memberRows(this.prisma, orgId, me, undefined, (await this.settings.get<number>("retention.session_idle_minutes"))),
      this.prisma.invitation.findMany({ where: { kind: "ORG_INVITE", usedAt: null }, orderBy: { createdAt: "desc" }, select: { id: true, email: true, expiresAt: true, createdAt: true, payload: true } }),
    ]);
    const members = new Set(users.map((u) => u.email));
    const open = invites.filter((i) => !members.has(i.email));
    // The roles each invitation will give when accepted (a role deleted since is simply not listed).
    const roleIds = [...new Set(open.flatMap((i) => invitedRoles(i.payload).roleIds))];
    const names = new Map((roleIds.length ? await this.prisma.role.findMany({ where: { orgId, id: { in: roleIds } }, select: { id: true, name: true } }) : []).map((r) => [r.id, r.name] as const));
    // Accounts locked after too many wrong passwords (Settings → Security), and for how much longer.
    const locked = await Promise.all(users.map((u) => this.limits.lockedFor(u.email)));
    return {
      users: users.map((u, i) => ({ ...u, signInLockedFor: locked[i]! })),
      // Invitations nobody has accepted yet: people, but no account so far.
      invitations: open.map((i) => ({
        id: i.id,
        email: i.email,
        expiresAt: i.expiresAt.toISOString(),
        createdAt: i.createdAt.toISOString(),
        expired: i.expiresAt <= new Date(),
        roles: invitedRoles(i.payload).roleIds.flatMap((id) => (names.has(id) ? [{ id, name: names.get(id)! }] : [])),
      })),
    };
  }

  /** The person, checked: in your organization, not you, and an owner only when you are one too. */
  private async target(req: AuthedRequest, permission: string, userId: string) {
    if (!idSchema.safeParse(userId).success) throw notFound();
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, permission, req.session.stepUpAt);
    if (userId === me) throw new BadRequestException({ code: "NOT_SELF", message: "Manage your own sign-in in Your account" });
    const [m, mine] = await Promise.all([
      this.prisma.membership.findFirst({ where: { orgId, userId }, include: { user: true } }),
      this.prisma.membership.findFirst({ where: { orgId, userId: me } }),
    ]);
    if (!m) throw notFound();
    if (m.isOwner && !mine?.isOwner) throw new ForbiddenException({ code: "OWNER_PROTECTED", message: "Only an owner can change another owner" });
    return { m, me, orgId };
  }

  /** Two-step verification off and its codes gone; with it required, they set up a new authenticator at their next sign-in. */
  @Post("users/:userId/mfa/reset")
  @HttpCode(204)
  async resetMfa(@Param("userId") userId: string, @Req() req: AuthedRequest): Promise<void> {
    const { m, me } = await this.target(req, "member.reset_mfa", userId);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: m.userId }, data: { totpEnabledAt: null, totpSecretEnc: null, totpLastStep: null, backupCodeHashes: Prisma.DbNull } });
      await tx.session.updateMany({ where: { userId: m.userId, revokedAt: null }, data: { revokedAt: new Date(), endReason: "admin" } });
      await notify(tx, m.userId, "security.mfa_reset_by_admin");
      await tx.trustedBrowser.deleteMany({ where: { userId: m.userId } });
      await this.audit.append({ actorId: me, action: "member.mfa_reset", resource: `user:${m.userId}`, outcome: "success", ip: req.ip }, tx);
    });
  }

  /** Every passkey of the person is removed (including those that unlock the vault); they sign in with their password. */
  @Post("users/:userId/passkeys/reset")
  @HttpCode(200)
  async resetPasskeys(@Param("userId") userId: string, @Req() req: AuthedRequest) {
    const { m, me } = await this.target(req, "member.reset_passkeys", userId);
    const removed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.webAuthnCredential.deleteMany({ where: { userId: m.userId } });
      await tx.session.updateMany({ where: { userId: m.userId, revokedAt: null }, data: { revokedAt: new Date(), endReason: "admin" } });
      await notify(tx, m.userId, "security.passkeys_reset_by_admin");
      await this.audit.append({ actorId: me, action: "member.passkeys_reset", resource: `user:${m.userId}`, outcome: "success", ip: req.ip, detail: { removed: count } }, tx);
      return count;
    });
    return { removed };
  }

  /**
   * A new temporary password for someone who has not signed in yet (the old one, or an activation link, stops working).
   * Once they have signed in, nobody but them can change their password: their keys depend on it.
   */
  @Post("users/:userId/temporary-password")
  @HttpCode(200)
  async temporaryPassword(@Param("userId") userId: string, @Body(new ZodPipe(temporaryPasswordSchema)) body: TemporaryPasswordRequest, @Req() req: AuthedRequest) {
    const { m, me } = await this.target(req, "member.invite", userId);
    if (m.user.status !== "PENDING_ACTIVATION") {
      throw new ConflictException({ code: "NOT_PENDING", message: "They have signed in already. Only they can change their password now." });
    }
    // You know this password, so it may open only an account whose access you could give (first sign-in checks it again).
    if (!(await this.access.mayHandOver(me, m.userId))) throw cannotHandOver();
    const expiresAt = new Date(Date.now() + TEMPORARY_PASSWORD_TTL_MS);
    const data = { kdfSalt: Buffer.from(body.kdfSalt, "base64url"), kdfParams: body.kdfParams, authHash: await hash(body.authKey), mustChange: body.mustChange, createdBy: me, expiresAt };
    await this.prisma.$transaction(async (tx) => {
      await tx.temporaryPassword.upsert({ where: { userId: m.userId }, create: { userId: m.userId, ...data }, update: { ...data, createdAt: new Date() } });
      await tx.invitation.updateMany({ where: { kind: "ACCOUNT_ACTIVATION", email: m.user.email, usedAt: null }, data: { usedAt: new Date() } });
      await this.audit.append({ actorId: me, action: "member.temporary_password", resource: `user:${m.userId}`, outcome: "success", ip: req.ip, detail: { mustChange: body.mustChange } }, tx);
    });
    return { temporaryPassword: { expiresAt: expiresAt.toISOString(), mustChange: body.mustChange } };
  }

  /** Someone's open sessions (device, address, when last used), to end one of them. */
  @Get("users/:userId/sessions")
  async sessions(@Param("userId") userId: string, @Req() req: AuthedRequest) {
    if (!idSchema.safeParse(userId).success) throw notFound();
    const orgId = await this.access.requireOrg(req.session.userId, "member.revoke_sessions");
    const m = await this.prisma.membership.findFirst({ where: { orgId, userId }, select: { userId: true } });
    if (!m) throw notFound();
    const idle = await this.settings.get<number>("retention.session_idle_minutes");
    const now = new Date();
    const rows = await this.prisma.session.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: now }, ...(idle > 0 ? { lastSeenAt: { gt: new Date(now.getTime() - idle * 60_000) } } : {}) },
      orderBy: { lastSeenAt: "desc" },
      select: { id: true, createdAt: true, lastSeenAt: true, ip: true, userAgent: true },
    });
    const since = onlineSince(now.getTime(), idle);
    return {
      sessions: rows.map((s) => ({
        id: s.id,
        createdAt: s.createdAt.toISOString(),
        lastSeenAt: s.lastSeenAt.toISOString(),
        ip: s.ip,
        userAgent: s.userAgent,
        online: s.lastSeenAt >= since,
        current: s.id === req.session.id,
      })),
    };
  }

  /** Ends one of someone's sessions (that browser is signed out at its next request). */
  @Post("users/:userId/sessions/:sessionId/revoke")
  @HttpCode(200)
  async revokeSession(@Param("userId") userId: string, @Param("sessionId") sessionId: string, @Req() req: AuthedRequest) {
    if (!idSchema.safeParse(sessionId).success) throw notFound();
    const { m, me } = await this.target(req, "member.revoke_sessions", userId);
    const { count } = await this.prisma.session.updateMany({ where: { id: sessionId, userId: m.userId, revokedAt: null }, data: { revokedAt: new Date(), endReason: "admin" } });
    if (!count) throw notFound();
    await this.audit.append({ actorId: me, action: "member.session_revoke", resource: `user:${m.userId}`, outcome: "success", ip: req.ip, detail: { session: sessionId } });
    return { revoked: count };
  }

  /** Ends a sign-in lock early (after too many wrong passwords), and clears the count. */
  @Post("users/:userId/unlock-sign-in")
  @HttpCode(200)
  async unlockSignIn(@Param("userId") userId: string, @Req() req: AuthedRequest) {
    const { m, me } = await this.target(req, "member.revoke_sessions", userId);
    const unlocked = await this.limits.unlock(m.user.email);
    await this.audit.append({ actorId: me, action: "member.sign_in_unlock", resource: `user:${m.userId}`, outcome: "success", ip: req.ip, detail: { wasLocked: unlocked } });
    return { unlocked };
  }

  @Post("users/:userId/sessions/revoke")
  @HttpCode(200)
  async revokeSessions(@Param("userId") userId: string, @Req() req: AuthedRequest) {
    const { m, me } = await this.target(req, "member.revoke_sessions", userId);
    const { count } = await this.prisma.session.updateMany({ where: { userId: m.userId, revokedAt: null }, data: { revokedAt: new Date(), endReason: "admin" } });
    await this.prisma.trustedBrowser.deleteMany({ where: { userId: m.userId } });
    await this.audit.append({ actorId: me, action: "member.sessions_revoke", resource: `user:${m.userId}`, outcome: "success", ip: req.ip, detail: { revoked: count } });
    return { revoked: count };
  }

  /** Signed out at once and kept out until reactivated. Their data and shares stay; owners cannot be suspended. */
  @Post("users/:userId/suspend")
  @HttpCode(204)
  async suspend(@Param("userId") userId: string, @Req() req: AuthedRequest): Promise<void> {
    const { m, me } = await this.target(req, "member.suspend", userId);
    if (m.isOwner) throw new ConflictException({ code: "OWNER_PROTECTED", message: "An owner cannot be suspended" });
    await this.prisma.$transaction(async (tx) => {
      await tx.membership.update({ where: { id: m.id }, data: { suspendedAt: new Date() } });
      // Someone who has not joined yet too: their temporary password or activation link must not let them in meanwhile.
      if (m.user.status !== "SUSPENDED") await tx.user.update({ where: { id: m.userId }, data: { status: "SUSPENDED" } });
      await tx.session.updateMany({ where: { userId: m.userId, revokedAt: null }, data: { revokedAt: new Date(), endReason: "suspended" } });
      await tx.trustedBrowser.deleteMany({ where: { userId: m.userId } });
      await this.audit.append({ actorId: me, action: "member.suspend", resource: `user:${m.userId}`, outcome: "success", ip: req.ip }, tx);
    });
  }

  @Post("users/:userId/reactivate")
  @HttpCode(204)
  async reactivate(@Param("userId") userId: string, @Req() req: AuthedRequest): Promise<void> {
    const { m, me } = await this.target(req, "member.suspend", userId);
    await this.prisma.$transaction(async (tx) => {
      await tx.membership.update({ where: { id: m.id }, data: { suspendedAt: null } });
      if (m.user.status === "SUSPENDED") await tx.user.update({ where: { id: m.userId }, data: { status: m.user.authHash ? "ACTIVE" : "PENDING_ACTIVATION" } });
      await this.audit.append({ actorId: me, action: "member.reactivate", resource: `user:${m.userId}`, outcome: "success", ip: req.ip }, tx);
    });
  }

  /**
   * Removes the person for good: their account, the vaults they own (and what is in them, for everyone those were
   * shared with) and their access to everything else. Only after suspending them first, or before they finished joining.
   */
  @Delete("users/:userId")
  @HttpCode(200)
  async remove(@Param("userId") userId: string, @Req() req: AuthedRequest) {
    const { m, me } = await this.target(req, "member.remove", userId);
    if (m.isOwner) throw new ConflictException({ code: "OWNER_PROTECTED", message: "An owner cannot be removed" });
    if (!m.suspendedAt && m.user.status !== "PENDING_ACTIVATION") throw new ConflictException({ code: "SUSPEND_FIRST", message: "Suspend this person first, then remove them" });
    const vaults = await this.prisma.$transaction(
      async (tx) => {
        const owned = await tx.vault.findMany({ where: { ownerId: m.userId }, select: { id: true } });
        for (const v of owned) {
          const [folders, items, people] = await Promise.all([
            tx.folder.findMany({ where: { vaultId: v.id }, select: { id: true } }),
            tx.item.findMany({ where: { vaultId: v.id }, select: { id: true } }),
            tx.keyEnvelope.findMany({ where: { vaultId: v.id, userId: { not: m.userId } }, select: { userId: true }, distinct: ["userId"] }),
          ]);
          await tx.grant.deleteMany({
            where: { OR: [{ scopeType: "vault", scopeId: v.id }, { scopeType: "folder", scopeId: { in: folders.map((f) => f.id) } }, { scopeType: "item", scopeId: { in: items.map((i) => i.id) } }] },
          });
          await tx.invitation.deleteMany({ where: { kind: "SHARE", usedAt: null, payload: { path: ["vaultId"], equals: v.id } } });
          await tx.vault.delete({ where: { id: v.id } });
          for (const p of people) await notify(tx, p.userId, "share.removed", { vaultId: v.id });
        }
        await tx.invitation.deleteMany({ where: { email: m.user.email, usedAt: null } });
        await tx.user.delete({ where: { id: m.userId } }); // sessions, passkeys, memberships, grants and envelopes go with it
        await this.audit.append({ actorId: me, action: "member.remove", resource: `user:${m.userId}`, outcome: "success", ip: req.ip, detail: { email: m.user.email, vaults: owned.length } }, tx);
        return owned.length;
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    return { removed: true, vaults };
  }

  /** A new activation link for someone an administrator created who has not set their password yet. The old link stops working. */
  @Post("users/:userId/activation")
  @HttpCode(200)
  async renewActivation(@Param("userId") userId: string, @Req() req: AuthedRequest) {
    const { m, me } = await this.target(req, "member.invite", userId);
    if (m.user.status !== "PENDING_ACTIVATION") throw new ConflictException({ code: "ALREADY_ACTIVE", message: "This person has already set their password" });
    // Without email the link is shown to you; with it you never see it, so nothing to check (a failed send is checked at registration).
    if (!this.mail.enabled && !(await this.access.mayHandOver(me, m.userId))) throw cannotHandOver();
    const { token, tokenHash } = newToken();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    await this.prisma.$transaction(async (tx) => {
      await tx.invitation.updateMany({ where: { kind: "ACCOUNT_ACTIVATION", email: m.user.email, usedAt: null }, data: { usedAt: new Date() } });
      await tx.invitation.create({ data: { kind: "ACCOUNT_ACTIVATION", email: m.user.email, tokenHash, createdBy: me, expiresAt } });
      // A link in place of a temporary password: they choose their own with it.
      await tx.temporaryPassword.deleteMany({ where: { userId: m.userId } });
      await this.audit.append({ actorId: me, action: "member.activation_renew", resource: `user:${m.userId}`, outcome: "success", ip: req.ip }, tx);
    });
    if (await this.mail.sendInvitation(m.user.email, token, "activation", expiresAt)) return { emailed: true, expiresAt: expiresAt.toISOString() };
    await shownTo(this.prisma, tokenHash, null, me);
    return { emailed: false, activationToken: token, expiresAt: expiresAt.toISOString() };
  }

  /** A fresh link for an invitation nobody has accepted yet (the old one stops working). */
  @Post("invitations/:id/renew")
  @HttpCode(200)
  async renewInvitation(@Param("id") id: string, @Req() req: AuthedRequest) {
    if (!idSchema.safeParse(id).success) throw notFound();
    const me = req.session.userId;
    await this.access.requireOrg(me, "member.invite");
    const old = await this.prisma.invitation.findFirst({ where: { id, kind: "ORG_INVITE", usedAt: null } });
    if (!old) throw notFound();
    const { token, tokenHash } = newToken();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    // The roles chosen with it stay, still tied to whoever chose them; who saw the old link does not carry over.
    const { roleIds, givenBy } = invitedRoles(old.payload);
    const payload = roleIds.length ? { roleIds, givenBy: givenBy ?? old.createdBy } : null;
    await this.prisma.$transaction(async (tx) => {
      await tx.invitation.delete({ where: { id } });
      await tx.invitation.create({ data: { kind: "ORG_INVITE", email: old.email, tokenHash, createdBy: me, expiresAt, payload: payload ?? Prisma.DbNull } });
      await this.audit.append({ actorId: me, action: "member.invite_renew", resource: old.email, outcome: "success", ip: req.ip }, tx);
    });
    if (await this.mail.sendInvitation(old.email, token, "invite", expiresAt)) return { emailed: true, expiresAt: expiresAt.toISOString() };
    // Shown to you, so it gives only the roles you could give too.
    await shownTo(this.prisma, tokenHash, payload, me);
    return { emailed: false, inviteToken: token, expiresAt: expiresAt.toISOString() };
  }

  @Delete("invitations/:id")
  @HttpCode(204)
  async cancelInvitation(@Param("id") id: string, @Req() req: AuthedRequest): Promise<void> {
    if (!idSchema.safeParse(id).success) throw notFound();
    const me = req.session.userId;
    await this.access.requireOrg(me, "member.invite");
    const inv = await this.prisma.invitation.findFirst({ where: { id, kind: "ORG_INVITE", usedAt: null } });
    if (!inv) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      await tx.invitation.delete({ where: { id } });
      await this.audit.append({ actorId: me, action: "member.invite_cancel", resource: inv.email, outcome: "success", ip: req.ip }, tx);
    });
  }
}
