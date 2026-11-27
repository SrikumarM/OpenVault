import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuditService } from "../audit/audit.service";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";
import { SettingsService } from "../settings/settings.service";

const TICK_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Recycle bin housekeeping. Deleting only moves things to the bin (the ciphertext is kept, the server still cannot
 * read it); this is where bin contents are erased for good, by hand or when the retention period ends.
 */
@Injectable()
export class TrashService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(TrashService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly settings: SettingsService,
  ) {}

  onModuleInit(): void {
    if (this.config.NODE_ENV === "test") return; // tests call purgeExpired() themselves
    this.timer = setInterval(() => void this.purgeExpired().catch((e) => this.log.warn(`bin cleanup failed: ${e instanceof Error ? e.message : "error"}`)), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Erases binned items for good: their ciphertext, history and attachments. The tombstone stays so sync clients keep the deletion. */
  async purgeItems(tx: Prisma.TransactionClient, vaultId: string, itemIds: string[]): Promise<number> {
    if (itemIds.length === 0) return 0;
    await tx.itemVersion.deleteMany({ where: { itemId: { in: itemIds } } });
    await tx.attachment.deleteMany({ where: { itemId: { in: itemIds } } });
    await this.endShares(tx, vaultId, "item", itemIds);
    // A sharing rule no longer counts an erased item as shared.
    await tx.shareRuleItem.deleteMany({ where: { itemId: { in: itemIds } } });
    const { count } = await tx.item.updateMany({ where: { id: { in: itemIds }, binned: true }, data: { binned: false, templateId: null } });
    return count;
  }

  /** A shared folder or item that is erased for good stops being shared: its key, envelopes and grants go. */
  private async endShares(tx: Prisma.TransactionClient, vaultId: string, kind: "item" | "folder", ids: string[]): Promise<void> {
    if (!ids.length) return;
    // Only this vault's keys of this kind: an item and a folder elsewhere may carry the same id.
    await tx.scopeKey.deleteMany({ where: { vaultId, scopeType: kind === "item" ? "ITEM" : "FOLDER", scopeId: { in: ids } } });
    await tx.grant.deleteMany({ where: { scopeType: kind, scopeId: { in: ids } } });
  }

  /** Erases binned folders: the encrypted name goes, the tombstone stays. */
  async purgeFolders(tx: Prisma.TransactionClient, vaultId: string, folderIds: string[]): Promise<number> {
    if (folderIds.length === 0) return 0;
    await this.endShares(tx, vaultId, "folder", folderIds);
    const { count } = await tx.folder.updateMany({ where: { id: { in: folderIds }, binned: true }, data: { binned: false, nameCt: Buffer.alloc(0) } });
    return count;
  }

  /** Everything binned in a vault, or only what was deleted before `olderThan`. */
  async purgeVault(tx: Prisma.TransactionClient, vaultId: string, olderThan?: Date): Promise<{ items: number; folders: number }> {
    const when = olderThan ? { deletedAt: { lt: olderThan } } : {};
    const items = await tx.item.findMany({ where: { vaultId, binned: true, ...when }, select: { id: true } });
    const folders = await tx.folder.findMany({ where: { vaultId, binned: true, ...when }, select: { id: true } });
    return {
      items: await this.purgeItems(tx, vaultId, items.map((i) => i.id)),
      folders: await this.purgeFolders(tx, vaultId, folders.map((f) => f.id)),
    };
  }

  /** Run hourly. Returns how many things were erased. */
  async purgeExpired(now = new Date()): Promise<number> {
    const days = (await this.settings.get<number>("retention.trash_days"));
    if (days === 0) return 0;
    const cutoff = new Date(now.getTime() - days * DAY_MS);
    const vaults = await this.prisma.item.findMany({ where: { binned: true, deletedAt: { lt: cutoff } }, select: { vaultId: true }, distinct: ["vaultId"] });
    const fvaults = await this.prisma.folder.findMany({ where: { binned: true, deletedAt: { lt: cutoff } }, select: { vaultId: true }, distinct: ["vaultId"] });
    let total = 0;
    for (const vaultId of new Set([...vaults, ...fvaults].map((v) => v.vaultId))) {
      await this.prisma.$transaction(async (tx) => {
        const r = await this.purgeVault(tx, vaultId, cutoff);
        const n = r.items + r.folders;
        if (n > 0) await this.audit.append({ actorId: null, action: "trash.auto_purge", resource: `vault:${vaultId}`, outcome: "success", detail: { items: r.items, folders: r.folders } }, tx);
        total += n;
      });
    }
    return total;
  }
}
