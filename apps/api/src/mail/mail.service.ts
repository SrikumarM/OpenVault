import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { createTransport } from "nodemailer";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";

export interface Outgoing {
  to: string;
  subject: string;
  text: string;
}

/** The part of a nodemailer transport we use, so tests can swap in a recorder. */
export interface Transport {
  sendMail(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
}

const TICK_MS = 15_000;
/** Notifications older than this are never emailed, so enabling SMTP does not replay history. */
const MAX_AGE_MS = 24 * 3_600_000;
const BATCH = 50;

/** Plain, generic wording only: email is not end-to-end encrypted, so it never carries item names or secrets. */
const SUBJECTS: Record<string, string> = {
  "share.received": "A vault was shared with you",
  "share.removed": "A vault was unshared from you",
  "share.scope_received": "A folder or item was shared with you",
  "security.password_changed": "Your account password was changed",
  "security.passphrase_changed": "Your vault passphrase was changed",
  "security.recovered": "Your account was recovered with a Recovery Key",
  "security.mfa_enabled": "Two-step verification was turned on",
  "security.mfa_disabled": "Two-step verification was turned off",
  "security.passkey_added": "A passkey was added",
  "security.passkey_removed": "A passkey was removed",
  "escrow.enabled": "Recovery escrow was turned on for your organization",
  "escrow.disabled": "Recovery escrow was turned off",
  "escrow.enrolled": "You joined recovery escrow",
  "escrow.withdrawn": "You left recovery escrow",
  "escrow.recovery_issued": "An administrator issued a new Recovery Key for your account",
  "backup.failed": "A database backup failed",
};

/**
 * Optional email. Without SMTP_URL nothing here does anything and the app behaves exactly as before:
 * in-app notifications only, and invitation links are shown to the administrator to hand over.
 *
 * Invitations are sent immediately. Notifications are sent from a small outbox: the notification row is the
 * queue, `emailedAt` claims it, and a failed send releases the claim for the next tick.
 */
@Injectable()
export class MailService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(MailService.name);
  private transport?: Transport;
  private from?: string;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    if (config.SMTP_URL && config.SMTP_FROM) {
      const u = new URL(config.SMTP_URL);
      const secure = u.protocol === "smtps:";
      this.transport = createTransport({
        host: u.hostname,
        port: u.port ? Number(u.port) : secure ? 465 : 587,
        secure,
        // Never let credentials cross the network in the clear outside development.
        requireTLS: !secure && config.NODE_ENV === "production",
        auth: u.username ? { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) } : undefined,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
      this.from = config.SMTP_FROM;
    }
  }

  get enabled(): boolean {
    return !!this.transport && !!this.from;
  }

  /** Tests only. */
  useTransport(transport: Transport, from: string): void {
    this.transport = transport;
    this.from = from;
  }

  onModuleInit(): void {
    if (this.config.NODE_ENV === "test") return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Returns whether the message was accepted by the SMTP server. Never throws and never logs addresses or bodies. */
  async trySend(message: Outgoing): Promise<boolean> {
    if (!this.transport || !this.from) return false;
    try {
      await this.transport.sendMail({ from: this.from, ...message });
      return true;
    } catch (e) {
      this.log.warn(`email could not be sent: ${e instanceof Error ? e.message.slice(0, 120) : "unknown error"}`);
      return false;
    }
  }

  private link(path: string): string {
    return `${this.config.WEB_ORIGIN.replace(/\/$/, "")}${path}`;
  }

  /** Account invitation or admin-created activation. The link carries the one-time token. */
  sendInvitation(to: string, token: string, kind: "invite" | "activation", expiresAt: Date): Promise<boolean> {
    const what = kind === "invite" ? "You have been invited to a password manager" : "An account was created for you in a password manager";
    return this.trySend({
      to,
      subject: what,
      text: [
        what + ".",
        "",
        "Open this link to choose your master password. It works once and expires on " + expiresAt.toUTCString() + ":",
        this.link(`/register?token=${token}`),
        "",
        "Your master password is chosen in your browser and is never sent to the server. Nobody, including the administrator, can recover it.",
        "If you were not expecting this, ignore this email.",
      ].join("\n"),
    });
  }

  private tickLock(): boolean {
    if (this.running) return false;
    this.running = true;
    return true;
  }

  private async tick(): Promise<void> {
    if (!this.enabled || !this.tickLock()) return;
    try {
      await this.deliverNotifications();
    } catch (e) {
      this.log.warn(`email outbox failed: ${e instanceof Error ? e.message.slice(0, 120) : "unknown error"}`);
    } finally {
      this.running = false;
    }
  }

  /** Emails notifications created in the last 24 hours that were not emailed yet. Returns how many were sent. */
  async deliverNotifications(): Promise<number> {
    if (!this.enabled) return 0;
    const rows = await this.prisma.notification.findMany({
      where: { emailedAt: null, createdAt: { gt: new Date(Date.now() - MAX_AGE_MS) }, user: { status: "ACTIVE" } },
      orderBy: { createdAt: "asc" },
      take: BATCH,
      include: { user: { select: { email: true } } },
    });
    let sent = 0;
    for (const n of rows) {
      const claim = await this.prisma.notification.updateMany({ where: { id: n.id, emailedAt: null }, data: { emailedAt: new Date() } });
      if (claim.count !== 1) continue; // another instance took it
      const subject = SUBJECTS[n.kind] ?? "Security notice";
      const ok = await this.trySend({
        to: n.user.email,
        subject,
        text: [subject + ".", "", "Sign in to review it: " + this.link("/vault"), "", "If this was not you, change your master password and review your sessions."].join("\n"),
      });
      if (ok) sent++;
      else {
        await this.prisma.notification.update({ where: { id: n.id }, data: { emailedAt: null } });
        break; // the server is probably down; try again on the next tick instead of hammering it
      }
    }
    return sent;
  }
}
