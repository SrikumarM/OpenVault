import { createHash, randomBytes } from "node:crypto";
import { Injectable } from "@nestjs/common";
import type { Session, User } from "@prisma/client";
import { PrismaService } from "../common/prisma.service";

export const SESSION_COOKIE = "pm_session";
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export type ActiveSession = Session & { user: User };

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

@Injectable()
export class SessionService {
  constructor(private readonly prisma: PrismaService) {}

  /** Returns the raw cookie token (shown once) and the CSRF token. Only a hash of the token is stored. */
  async create(userId: string): Promise<{ token: string; csrfToken: string; expiresAt: Date }> {
    const token = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await this.prisma.session.create({
      data: { userId, tokenHash: hashToken(token), csrfSecret: csrfToken, expiresAt },
    });
    return { token, csrfToken, expiresAt };
  }

  async resolve(token: string | undefined): Promise<ActiveSession | null> {
    if (!token || token.length > 128) return null;
    const session = await this.prisma.session.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: true },
    });
    if (!session || session.revokedAt || session.expiresAt <= new Date()) return null;
    if (session.user.status !== "ACTIVE") return null;
    return session;
  }

  async markStepUp(sessionId: string): Promise<void> {
    await this.prisma.session.update({ where: { id: sessionId }, data: { stepUpAt: new Date() } });
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.prisma.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  }

  async revoke(sessionId: string): Promise<void> {
    await this.prisma.session.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date() } });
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
