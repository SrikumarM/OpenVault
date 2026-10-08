import { createHmac } from "node:crypto";
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";
import { AuditService } from "./audit.service";

const BATCH = 200;
const TICK_MS = 30_000;
const PURGE_EVERY_MS = 6 * 3_600_000;

/**
 * Ships audit events to an external collector (SIEM, log store) as signed JSON:
 *   POST AUDIT_FORWARD_URL   X-PM-Signature: sha256=HMAC(AUDIT_FORWARD_SECRET, body)
 * Delivery is at-least-once and in order; `auditForwardedSeq` only advances after a 2xx answer.
 * Also applies the configured retention. Disabled in tests, which call the methods directly.
 */
@Injectable()
export class AuditForwarder implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(AuditForwarder.name);
  private timer?: NodeJS.Timeout;
  private lastPurge = 0;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  get enabled(): boolean {
    return !!this.config.AUDIT_FORWARD_URL && !!this.config.AUDIT_FORWARD_SECRET;
  }

  onModuleInit(): void {
    if (this.config.NODE_ENV === "test") return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (this.enabled) await this.forwardPending();
      if (Date.now() - this.lastPurge > PURGE_EVERY_MS) {
        this.lastPurge = Date.now();
        await this.applyRetention();
      }
    } catch (e) {
      this.log.warn(`audit housekeeping failed: ${e instanceof Error ? e.message : "unknown error"}`);
    } finally {
      this.running = false;
    }
  }

  /** Sends batches until caught up or a delivery fails. Returns the number of events delivered. */
  async forwardPending(): Promise<number> {
    if (!this.enabled) return 0;
    let sent = 0;
    for (;;) {
      const settings = await this.prisma.instanceSettings.findUnique({ where: { id: 1 } });
      const from = settings?.auditForwardedSeq ?? 0n;
      const rows = await this.prisma.auditEvent.findMany({ where: { seq: { gt: from } }, orderBy: { seq: "asc" }, take: BATCH });
      if (rows.length === 0) return sent;
      const body = JSON.stringify({
        events: rows.map((r) => ({
          seq: r.seq.toString(),
          at: r.at.toISOString(),
          actorId: r.actorId,
          action: r.action,
          resource: r.resource,
          outcome: r.outcome,
          ip: r.ip,
          detail: r.detail,
          prevHash: r.prevHash,
          hash: r.hash,
        })),
      });
      const signature = createHmac("sha256", this.config.AUDIT_FORWARD_SECRET!).update(body).digest("hex");
      const res = await fetch(this.config.AUDIT_FORWARD_URL!, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pm-signature": `sha256=${signature}` },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`collector answered ${res.status}`);
      const last = rows[rows.length - 1]!.seq;
      await this.prisma.instanceSettings.upsert({
        where: { id: 1 },
        update: { auditForwardedSeq: last },
        create: { id: 1, auditForwardedSeq: last },
      });
      sent += rows.length;
      if (rows.length < BATCH) return sent;
    }
  }

  /** Purges per the stored retention. With forwarding on, nothing that was not delivered yet is removed. */
  async applyRetention(): Promise<number> {
    const settings = await this.prisma.instanceSettings.findUnique({ where: { id: 1 } });
    if (!settings?.auditRetentionDays) return 0;
    return this.audit.purgeOlderThan(settings.auditRetentionDays, this.enabled ? settings.auditForwardedSeq : undefined);
  }
}
