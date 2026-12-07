import { Inject, Injectable } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { Request, Response } from "express";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";
import { SettingsService } from "../settings/settings.service";
import { readCookie } from "./session.service";

export const TRUST_COOKIE = "pm_trust";
const DAY_MS = 86_400_000;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Trusted browsers (ADR-014). After a correct password and two-step code a person may trust their browser for the
 * organization's number of days: signing in there then needs the password but not the code. The browser holds a random
 * token in an httpOnly cookie; the server keeps only its hash, tied to that person. It is dropped when the password
 * changes, two-step is reset or turned off, everyone's sessions are ended, the person is suspended, or they forget it.
 */
@Injectable()
export class TrustedBrowsers {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Days a browser may be trusted for; 0 = never offered. */
  days(): Promise<number> {
    return this.settings.get<number>("security.trust_browser_days");
  }

  /** Whether this request comes from a browser this person trusted (and that trust is still valid). */
  async isTrusted(req: Request, userId: string): Promise<boolean> {
    if ((await this.days()) <= 0) return false;
    const token = readCookie(req.headers.cookie, TRUST_COOKIE);
    if (!token || token.length > 128) return false;
    const row = await this.prisma.trustedBrowser.findUnique({ where: { tokenHash: hash(token) } });
    if (!row || row.userId !== userId || row.expiresAt <= new Date()) return false;
    await this.prisma.trustedBrowser.update({ where: { id: row.id }, data: { lastUsedAt: new Date(), ip: req.ip ?? null } }).catch(() => undefined);
    return true;
  }

  /** Trusts this browser for the organization's number of days. */
  async trust(req: Request, res: Response, userId: string): Promise<{ until: string } | null> {
    const days = await this.days();
    if (days <= 0) return null;
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + days * DAY_MS);
    // one trust per person and browser: a new one replaces what this cookie held
    const old = readCookie(req.headers.cookie, TRUST_COOKIE);
    if (old) await this.prisma.trustedBrowser.deleteMany({ where: { tokenHash: hash(old), userId } });
    await this.prisma.trustedBrowser.create({ data: { userId, tokenHash: hash(token), userAgent: req.headers["user-agent"]?.slice(0, 300) ?? null, ip: req.ip ?? null, expiresAt } });
    res.cookie(TRUST_COOKIE, token, { httpOnly: true, secure: this.config.NODE_ENV === "production", sameSite: "lax", path: `${this.config.BASE_PATH}/api`, maxAge: days * DAY_MS });
    return { until: expiresAt.toISOString() };
  }

  /** Every browser this person trusted stops being trusted. */
  async revokeAll(userId: string, tx: Prisma.TransactionClient = this.prisma): Promise<number> {
    return (await tx.trustedBrowser.deleteMany({ where: { userId } })).count;
  }

  /** How many browsers this person trusts now, for Your account. */
  count(userId: string): Promise<number> {
    return this.prisma.trustedBrowser.count({ where: { userId, expiresAt: { gt: new Date() } } });
  }
}
