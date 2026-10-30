import { Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { idSchema, notificationsQuerySchema, type NotificationsQuery } from "@pm/validation";
import type { Prisma } from "@prisma/client";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";

export type NotificationKind =
  | "share.received"
  | "share.removed"
  | "share.scope_received"
  | "security.password_changed"
  | "security.passphrase_changed"
  | "security.recovered"
  | "security.mfa_enabled"
  | "security.mfa_disabled"
  | "security.passkey_added"
  | "security.passkey_removed"
  | "security.mfa_reset_by_admin"
  | "security.passkeys_reset_by_admin"
  | "escrow.enabled"
  | "escrow.disabled"
  | "escrow.enrolled"
  | "escrow.withdrawn"
  | "escrow.recovery_issued"
  | "backup.failed";

/** Writes an in-app notification. Pass the surrounding transaction so it is atomic with the action. */
export async function notify(
  db: Prisma.TransactionClient | PrismaService,
  userId: string,
  kind: NotificationKind,
  data?: Prisma.InputJsonValue,
): Promise<void> {
  await db.notification.create({ data: { userId, kind, data } });
}

/** In-app only (SMTP is optional). Notifications never contain secrets or item names. */
@Controller("notifications")
@UseGuards(SessionGuard)
export class NotificationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(@Query(new ZodPipe(notificationsQuerySchema)) q: NotificationsQuery, @Req() req: AuthedRequest) {
    const userId = req.session.userId;
    const [rows, unread] = await Promise.all([
      this.prisma.notification.findMany({
        where: { userId, ...(q.unread ? { readAt: null } : {}) },
        orderBy: { createdAt: "desc" },
        take: q.limit,
      }),
      this.prisma.notification.count({ where: { userId, readAt: null } }),
    ]);
    return {
      unread,
      notifications: rows.map((n) => ({ id: n.id, kind: n.kind, data: n.data, createdAt: n.createdAt.toISOString(), read: n.readAt !== null })),
    };
  }

  @Post("read-all")
  @HttpCode(204)
  async readAll(@Req() req: AuthedRequest): Promise<void> {
    await this.prisma.notification.updateMany({ where: { userId: req.session.userId, readAt: null }, data: { readAt: new Date() } });
  }

  @Post(":id/read")
  @HttpCode(204)
  async read(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    // Scoped to the caller, so another user's id is simply a no-op.
    await this.prisma.notification.updateMany({ where: { id, userId: req.session.userId, readAt: null }, data: { readAt: new Date() } });
  }
}
