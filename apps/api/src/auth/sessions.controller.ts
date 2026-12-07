import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Inject, NotFoundException, Param, Post, Put, Req, Res, UseGuards } from "@nestjs/common";
import { idSchema, securityPolicySchema, type SecurityPolicyRequest } from "@pm/validation";
import type { Response } from "express";
import { AccessService, STEP_UP_WINDOW_SECONDS } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { AuthedRequest, SessionGuard } from "./guards";
import { SESSION_COOKIE } from "./session.service";
import { SettingsService } from "../settings/settings.service";

/**
 * "Where am I signed in?" People can see their own sessions and, with `account.sessions.manage` (own scope), end any of
 * them; signing out of the one in use is always possible. Ending all the others needs a recent password confirmation,
 * because it is what you do when a device is lost. Administrators end someone else's with `member.revoke_sessions`. The same controller carries the organization
 * limit for the idle auto-lock (the lock itself runs in the browser, where the keys are).
 */
@Controller()
@UseGuards(SessionGuard)
export class SessionsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get("auth/sessions")
  async list(@Req() req: AuthedRequest) {
    const rows = await this.prisma.session.findMany({
      where: { userId: req.session.userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastSeenAt: "desc" },
      take: 100,
    });
    return {
      sessions: rows.map((s) => ({
        id: s.id,
        userAgent: s.userAgent,
        ip: s.ip,
        createdAt: s.createdAt.toISOString(),
        lastSeenAt: s.lastSeenAt.toISOString(),
        current: s.id === req.session.id,
      })),
    };
  }

  /** Ends one of your sessions. Ending the one you are using signs you out here too. */
  @Delete("auth/sessions/:id")
  @HttpCode(200)
  async end(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const s = await this.prisma.session.findFirst({ where: { id, userId: req.session.userId, revokedAt: null } });
    if (!s) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
    if (id !== req.session.id) await this.access.requireSelf(req.session.userId, "account.sessions.manage");
    await this.prisma.$transaction(async (tx) => {
      await tx.session.update({ where: { id }, data: { revokedAt: new Date(), endReason: id === req.session.id ? "signed_out" : "ended_by_you" } });
      await this.audit.append({ actorId: req.session.userId, action: "session.revoke", resource: `session:${id}`, outcome: "success", ip: req.ip, detail: { current: id === req.session.id } }, tx);
    });
    const current = id === req.session.id;
    if (current) res.clearCookie(SESSION_COOKIE, { path: this.config.BASE_PATH || "/" });
    return { revoked: 1, current };
  }

  @Post("auth/sessions/revoke-others")
  @HttpCode(200)
  async endOthers(@Req() req: AuthedRequest) {
    await this.access.requireSelf(req.session.userId, "account.sessions.manage");
    const at = req.session.stepUpAt;
    if (!at || Date.now() - at.getTime() > STEP_UP_WINDOW_SECONDS * 1000) {
      throw new ForbiddenException({ code: "STEP_UP_REQUIRED", message: "Re-enter your password to continue" });
    }
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.session.updateMany({ where: { userId: req.session.userId, revokedAt: null, id: { not: req.session.id } }, data: { revokedAt: new Date(), endReason: "ended_by_you" } });
      await this.audit.append({ actorId: req.session.userId, action: "session.revoke_all", outcome: "success", ip: req.ip, detail: { revoked: count } }, tx);
      return { revoked: count };
    });
  }

  // ---- organization limit for the idle auto-lock ----

  /** Any signed-in user may read it: the browser needs it to cap the user's own choice. */
  @Get("policy")
  async policy() {
    const s = await this.prisma.instanceSettings.findUnique({ where: { id: 1 } });
    const background = await this.settings.get<number>("security.background_lock_minutes");
    // backgroundLockMinutes: when set, everyone's tab locks after that long in the background (ADR-015)
    return { maxIdleLockMinutes: s?.maxIdleLockMinutes ?? null, backgroundLockMinutes: background > 0 ? background : null };
  }

  @Put("settings/security")
  async setPolicy(@Body(new ZodPipe(securityPolicySchema)) body: SecurityPolicyRequest, @Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "security.manage", req.session.stepUpAt);
    await this.prisma.$transaction(async (tx) => {
      await tx.instanceSettings.update({ where: { id: 1 }, data: { maxIdleLockMinutes: body.maxIdleLockMinutes } });
      await this.audit.append({ actorId: req.session.userId, action: "settings.security.update", outcome: "success", ip: req.ip, detail: { maxIdleLockMinutes: body.maxIdleLockMinutes } }, tx);
    });
    return { maxIdleLockMinutes: body.maxIdleLockMinutes };
  }
}
