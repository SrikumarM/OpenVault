import { createHmac } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";

export interface AuditInput {
  actorId?: string | null;
  action: string;
  resource?: string | null;
  outcome: "success" | "failure" | "denied";
  ip?: string | null;
  detail?: Prisma.InputJsonValue;
}

const GENESIS = "GENESIS";
const CHAIN_LOCK = 7_001;

/** Append-only, hash-chained log: hash = HMAC(key, prevHash || canonical record). Never put secrets in `detail`. */
@Injectable()
export class AuditService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Pass `tx` to make the event atomic with the action it records. */
  async append(input: AuditInput, tx?: Prisma.TransactionClient): Promise<void> {
    if (tx) return this.write(tx, input);
    await this.prisma.$transaction((t) => this.write(t, input));
  }

  private async write(tx: Prisma.TransactionClient, input: AuditInput): Promise<void> {
    // Serialize chain writers so two events cannot share the same predecessor.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CHAIN_LOCK})`;
    const last = await tx.auditEvent.findFirst({ orderBy: { seq: "desc" }, select: { hash: true } });
    const prevHash = last?.hash ?? GENESIS;
    const at = new Date();
    const record = {
      at: at.toISOString(),
      actorId: input.actorId ?? null,
      action: input.action,
      resource: input.resource ?? null,
      outcome: input.outcome,
      ip: input.ip ?? null,
      detail: input.detail ?? null,
    };
    await tx.auditEvent.create({
      data: { ...record, at, detail: input.detail, prevHash, hash: computeHash(this.config.AUDIT_HMAC_KEY, prevHash, record) },
    });
  }

  /** Recomputes the chain; returns the first broken sequence number, or null if intact. */
  async verify(): Promise<bigint | null> {
    // After a purge the chain starts at a stored anchor instead of at the genesis marker.
    const settings = await this.prisma.instanceSettings.findUnique({ where: { id: 1 } });
    const anchorSeq = settings?.auditAnchorSeq ?? 0n;
    const rows = await this.prisma.auditEvent.findMany({ where: { seq: { gt: anchorSeq } }, orderBy: { seq: "asc" } });
    let prev = settings?.auditAnchorHash ?? GENESIS;
    for (const r of rows) {
      const record = {
        at: r.at.toISOString(),
        actorId: r.actorId,
        action: r.action,
        resource: r.resource,
        outcome: r.outcome,
        ip: r.ip,
        detail: r.detail ?? null,
      };
      if (r.prevHash !== prev || r.hash !== computeHash(this.config.AUDIT_HMAC_KEY, prev, record)) return r.seq;
      prev = r.hash;
    }
    return null;
  }

  /**
   * Deletes events older than `days` and records the last deleted event as the new chain anchor, so
   * `verify()` still passes. The newest event is always kept. Returns how many rows were removed.
   */
  async purgeOlderThan(days: number, maxSeq?: bigint): Promise<number> {
    const cutoff = new Date(Date.now() - days * 86_400_000);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CHAIN_LOCK})`;
      const newest = await tx.auditEvent.findFirst({ orderBy: { seq: "desc" }, select: { seq: true } });
      const last = await tx.auditEvent.findFirst({
        where: {
          at: { lt: cutoff },
          seq: { ...(newest ? { lt: newest.seq } : {}), ...(maxSeq !== undefined ? { lte: maxSeq } : {}) },
        },
        orderBy: { seq: "desc" },
        select: { seq: true, hash: true },
      });
      if (!last) return 0;
      const { count } = await tx.auditEvent.deleteMany({ where: { seq: { lte: last.seq } } });
      await tx.instanceSettings.upsert({
        where: { id: 1 },
        update: { auditAnchorSeq: last.seq, auditAnchorHash: last.hash },
        create: { id: 1, auditAnchorSeq: last.seq, auditAnchorHash: last.hash },
      });
      return count;
    });
  }
}

function computeHash(key: string, prevHash: string, record: object): string {
  return createHmac("sha256", key).update(prevHash).update("\n").update(canonical(record)).digest("hex");
}

/** Key-sorted JSON, because JSONB does not preserve key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
