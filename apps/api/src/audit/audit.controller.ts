import { Body, Controller, Get, HttpCode, Header, Post, Query, Req, UseGuards } from "@nestjs/common";
import { auditQuerySchema, retentionSchema, type AuditQuery, type RetentionRequest } from "@pm/validation";
import { AccessService } from "../access/access.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { AuditForwarder } from "./audit-forwarder";
import { AuditService } from "./audit.service";

const csvCell = (v: unknown): string => {
  let s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  // Spreadsheet formula injection: neutralise cells that start with a formula character.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

@Controller("audit")
@UseGuards(SessionGuard)
export class AuditController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly forwarder: AuditForwarder,
  ) {}

  private async rows(q: AuditQuery) {
    const rows = await this.prisma.auditEvent.findMany({
      where: {
        ...(q.before ? { seq: { lt: BigInt(q.before) } } : {}),
        ...(q.action ? { action: { startsWith: q.action } } : {}),
        ...(q.outcome ? { outcome: q.outcome } : {}),
      },
      orderBy: { seq: "desc" },
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    const actors = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(page.map((r) => r.actorId).filter((x): x is string => !!x))] } },
      select: { id: true, email: true },
    });
    const email = new Map(actors.map((a) => [a.id, a.email]));
    return {
      events: page.map((r) => ({
        seq: r.seq.toString(),
        at: r.at.toISOString(),
        actor: r.actorId ? (email.get(r.actorId) ?? r.actorId) : null,
        action: r.action,
        resource: r.resource,
        outcome: r.outcome,
        ip: r.ip,
        detail: r.detail,
      })),
      hasMore: rows.length > q.limit,
    };
  }

  /** Newest first. `before` is the seq of the last row you already have. */
  @Get()
  async list(@Query(new ZodPipe(auditQuerySchema)) q: AuditQuery, @Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "audit.read");
    return this.rows(q);
  }

  /** Recomputes the hash chain. `brokenAt` is the first sequence number that does not match, or null. */
  @Get("verify")
  async verify(@Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "audit.read");
    const broken = await this.audit.verify();
    return { intact: broken === null, brokenAt: broken === null ? null : broken.toString() };
  }

  /** Retention setting, the chain anchor left by past purges, and the forwarding position. */
  @Get("retention")
  async retention(@Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "logs.manage_retention", req.session.stepUpAt);
    const s = await this.prisma.instanceSettings.findUnique({ where: { id: 1 } });
    return {
      days: s?.auditRetentionDays ?? null,
      anchorSeq: (s?.auditAnchorSeq ?? 0n).toString(),
      forwarding: { enabled: this.forwarder.enabled, forwardedSeq: (s?.auditForwardedSeq ?? 0n).toString() },
    };
  }

  /** `days: null` keeps everything. The minimum is 30 days. */
  @Post("retention")
  @HttpCode(204)
  async setRetention(@Body(new ZodPipe(retentionSchema)) body: RetentionRequest, @Req() req: AuthedRequest): Promise<void> {
    await this.access.requireOrg(req.session.userId, "logs.manage_retention", req.session.stepUpAt);
    await this.prisma.instanceSettings.upsert({
      where: { id: 1 },
      update: { auditRetentionDays: body.days },
      create: { id: 1, auditRetentionDays: body.days },
    });
    await this.audit.append({ actorId: req.session.userId, action: "audit.retention_update", outcome: "success", ip: req.ip, detail: { days: body.days } });
  }

  /** Applies the stored retention now. The purge is itself logged after the anchor is written. */
  @Post("purge")
  @HttpCode(200)
  async purge(@Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "logs.manage_retention", req.session.stepUpAt);
    const removed = await this.forwarder.applyRetention();
    await this.audit.append({ actorId: req.session.userId, action: "audit.purge", outcome: "success", ip: req.ip, detail: { removed } });
    return { removed };
  }

  /** Delivers pending events to the configured collector now. */
  @Post("forward")
  @HttpCode(200)
  async forward(@Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "logs.manage_storage");
    return { sent: await this.forwarder.forwardPending() };
  }

  @Get("export")
  @Header("Cache-Control", "no-store")
  @Header("Content-Type", "text/csv; charset=utf-8")
  @Header("Content-Disposition", 'attachment; filename="audit.csv"')
  async export(@Query(new ZodPipe(auditQuerySchema)) q: AuditQuery, @Req() req: AuthedRequest): Promise<string> {
    await this.access.requireOrg(req.session.userId, "audit.export");
    await this.audit.append({ actorId: req.session.userId, action: "audit.export", outcome: "success", ip: req.ip });
    const { events } = await this.rows({ ...q, limit: Math.min(q.limit, 5000) });
    const head = ["seq", "at", "actor", "action", "resource", "outcome", "ip", "detail"];
    return [head.join(","), ...events.map((e) => head.map((h) => csvCell(e[h as keyof typeof e])).join(","))].join("\r\n");
  }
}
