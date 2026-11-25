import { Body, Controller, Get, HttpCode, Header, Post, Query, Req, UseGuards } from "@nestjs/common";
import { auditExportSchema, auditQuerySchema, retentionSchema, type AuditExportQuery, type AuditQuery, type RetentionRequest } from "@pm/validation";
import type { Prisma } from "@prisma/client";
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

  /** The filters, combined with AND (a list of action prefixes matches any of them). Null: nothing can match. */
  private async where(q: AuditQuery | AuditExportQuery): Promise<Prisma.AuditEventWhereInput | null> {
    const and: Prisma.AuditEventWhereInput[] = [];
    if (q.before) and.push({ seq: { lt: BigInt(q.before) } });
    if (q.after) and.push({ seq: { gt: BigInt(q.after) } });
    if (q.action) and.push({ OR: q.action.split(",").map((p) => ({ action: { startsWith: p } })) });
    if (q.outcome) and.push({ outcome: q.outcome });
    if (q.actor === "system") and.push({ actorId: null });
    else if (q.actor) {
      const who = await this.prisma.user.findUnique({ where: { email: q.actor }, select: { id: true } });
      if (!who) return null;
      and.push({ actorId: who.id });
    }
    if (q.resource) and.push({ resource: q.resource });
    if (q.from) and.push({ at: { gte: new Date(q.from) } });
    if (q.to) and.push({ at: { lte: new Date(q.to) } });
    return and.length ? { AND: and } : {};
  }

  private async rows(q: AuditQuery | AuditExportQuery) {
    const where = await this.where(q);
    const pageNo = "page" in q ? q.page : undefined;
    if (!where) return { events: [], hasMore: false, ...(pageNo ? { total: 0, page: 1, pages: 1 } : {}) };
    // A page number counts what matches, so the viewer can say "51–100 of 1,234" and jump to a page.
    const total = pageNo ? await this.prisma.auditEvent.count({ where }) : 0;
    const pages = Math.max(1, Math.ceil(total / q.limit));
    const at = pageNo ? Math.min(pageNo, pages) : 0;
    const rows = await this.prisma.auditEvent.findMany({ where, orderBy: { seq: q.order }, take: q.limit + 1, ...(at ? { skip: (at - 1) * q.limit } : {}) });
    const page = rows.slice(0, q.limit);
    // People are named by email: who did it, and who it was about.
    const people = new Set(page.map((r) => r.actorId).filter((x): x is string => !!x));
    for (const r of page) if (r.resource?.startsWith("user:")) people.add(r.resource.slice(5));
    const users = await this.prisma.user.findMany({ where: { id: { in: [...people] } }, select: { id: true, email: true } });
    const email = new Map(users.map((a) => [a.id, a.email]));
    return {
      events: page.map((r) => ({
        seq: r.seq.toString(),
        at: r.at.toISOString(),
        actor: r.actorId ? (email.get(r.actorId) ?? r.actorId) : null,
        actorId: r.actorId,
        action: r.action,
        resource: r.resource,
        resourceLabel: r.resource?.startsWith("user:") ? (email.get(r.resource.slice(5)) ?? null) : null,
        outcome: r.outcome,
        ip: r.ip,
        detail: r.detail,
        // the event's place in the tamper-evident chain, for the expanded view (ADR-016)
        hash: r.hash,
        prevHash: r.prevHash,
      })),
      hasMore: rows.length > q.limit,
      ...(at ? { total, page: at, pages } : {}),
    };
  }

  /**
   * Newest first by default (`before` is the seq of the last row you already have); oldest first with `order=asc`
   * (then `after`). Filters: action prefixes, outcome, actor email or "system", resource, and a time range.
   */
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
    await this.access.requireOrg(req.session.userId, "logs.manage_storage", req.session.stepUpAt);
    return { sent: await this.forwarder.forwardPending() };
  }

  @Get("export")
  @Header("Cache-Control", "no-store")
  @Header("Content-Type", "text/csv; charset=utf-8")
  @Header("Content-Disposition", 'attachment; filename="audit.csv"')
  async export(@Query(new ZodPipe(auditExportSchema)) q: AuditExportQuery, @Req() req: AuthedRequest): Promise<string> {
    await this.access.requireOrg(req.session.userId, "audit.export");
    const { events } = await this.rows(q);
    const { limit: _limit, ...filters } = q;
    await this.audit.append({ actorId: req.session.userId, action: "audit.export", outcome: "success", ip: req.ip, detail: { filters, count: events.length } });
    const head = ["seq", "at", "actor", "action", "resource", "resourceLabel", "outcome", "ip", "detail"];
    return [head.join(","), ...events.map((e) => head.map((h) => csvCell(e[h as keyof typeof e])).join(","))].join("\r\n");
  }
}
