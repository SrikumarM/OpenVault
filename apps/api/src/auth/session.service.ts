import { createHash, randomBytes } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Session, User } from "@prisma/client";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";
import { SettingsService } from "../settings/settings.service";

export const SESSION_COOKIE = "pm_session";
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** `lastSeenAt` is refreshed at most this often, so reads do not turn into writes. */
const TOUCH_EVERY_MS = 60_000;

export type ActiveSession = Session & { user: User };

/** Why a session ended, as the sign-in screen explains it to whoever still holds its cookie. */
export type EndReason = "signed_out" | "admin" | "suspended" | "idle" | "expired" | "password_changed" | "recovered" | "ended_by_you";

/** What a cookie stands for: a live session, or one that ended (with why, when the server knows; never for a stranger's token). */
export type Inspected = { session: ActiveSession; ended?: undefined } | { session: null; ended: EndReason | null };

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

@Injectable()
export class SessionService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly settings: SettingsService,
  ) {}

  /** Returns the raw cookie token (shown once) and the CSRF token. Only a hash of the token is stored. */
  async create(userId: string, meta: { userAgent?: string; ip?: string } = {}): Promise<{ token: string; csrfToken: string; expiresAt: Date }> {
    const token = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await this.prisma.session.create({
      data: { userId, tokenHash: hashToken(token), csrfSecret: csrfToken, expiresAt, userAgent: meta.userAgent?.slice(0, 255), ip: meta.ip?.slice(0, 64) },
    });
    return { token, csrfToken, expiresAt };
  }

  async resolve(token: string | undefined): Promise<ActiveSession | null> {
    return (await this.inspect(token)).session;
  }

  /**
   * Like `resolve`, and for a session that has ended it also says why, so the person is not just dropped on the sign-in
   * screen without a word. Only the holder of the cookie learns this; an unknown token gets no reason.
   */
  async inspect(token: string | undefined): Promise<Inspected> {
    if (!token || token.length > 128) return { session: null, ended: null };
    const session = await this.prisma.session.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: true },
    });
    if (!session) return { session: null, ended: null };
    if (session.revokedAt) return { session: null, ended: (session.endReason as EndReason | null) ?? null };
    if (session.expiresAt <= new Date()) return { session: null, ended: "expired" };
    if (session.user.status !== "ACTIVE") return { session: null, ended: session.user.status === "SUSPENDED" ? "suspended" : null };

    // Idle timeout: a session nobody has used for a while is ended, so a forgotten browser does not stay signed in.
    const idleMs = (await this.settings.get<number>("retention.session_idle_minutes")) * 60_000;
    const idle = Date.now() - session.lastSeenAt.getTime();
    if (idleMs > 0 && idle > idleMs) {
      await this.revoke(session.id, "idle");
      return { session: null, ended: "idle" };
    }
    if (idle > TOUCH_EVERY_MS) await this.prisma.session.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
    return { session };
  }

  async markStepUp(sessionId: string): Promise<void> {
    await this.prisma.session.update({ where: { id: sessionId }, data: { stepUpAt: new Date() } });
  }

  async revokeAllForUser(userId: string, endReason: EndReason): Promise<void> {
    await this.prisma.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date(), endReason } });
  }

  async revoke(sessionId: string, endReason: EndReason): Promise<void> {
    await this.prisma.session.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date(), endReason } });
  }
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}
