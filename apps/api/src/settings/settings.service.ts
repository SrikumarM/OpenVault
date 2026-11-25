import { Inject, Injectable } from "@nestjs/common";
import { SETTINGS, settingDef, settingValue, type PublicSettings, type SettingDef } from "@pm/validation";
import { Prisma } from "@prisma/client";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { PrismaService } from "../common/prisma.service";

/** How long a read is reused. Some settings are read on every request (the address allowlist, CORS). */
const CACHE_MS = 5_000;

interface Snapshot {
  at: number;
  saved: Record<string, unknown>;
  registrationMethods: string[];
  hasLogo: boolean;
}

/**
 * The organization's settings (ADR-011): the registry in @pm/validation says what exists and what is allowed; the
 * values are one JSON object on the single InstanceSettings row. Three were environment variables before, and their
 * environment value stays the default, so an existing deployment behaves the same until someone changes it.
 */
@Injectable()
export class SettingsService {
  private snapshot: Snapshot | null = null;
  private loading: Promise<Snapshot> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** The default of a setting: the environment's value for the ones that used to be configured there. */
  fallbackOf(def: SettingDef): unknown {
    switch (def.key) {
      case "retention.item_history":
        return this.config.ITEM_HISTORY_MAX;
      case "retention.trash_days":
        return this.config.TRASH_RETENTION_DAYS;
      case "retention.session_idle_minutes":
        return this.config.SESSION_IDLE_TIMEOUT_MINUTES;
      default:
        return def.fallback;
    }
  }

  private async load(): Promise<Snapshot> {
    if (this.snapshot && Date.now() - this.snapshot.at < CACHE_MS) return this.snapshot;
    this.loading ??= (async () => {
      try {
        const row = await this.prisma.instanceSettings.findUnique({ where: { id: 1 }, select: { settings: true, registrationMethods: true, logo: true } });
        const saved = row?.settings && typeof row.settings === "object" && !Array.isArray(row.settings) ? (row.settings as Record<string, unknown>) : {};
        this.snapshot = { at: Date.now(), saved, registrationMethods: row?.registrationMethods ?? ["invite"], hasLogo: !!row?.logo };
        return this.snapshot;
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  /** Forget the cached copy (after a change, so the next read sees it). */
  invalidate(): void {
    this.snapshot = null;
  }

  async get<T = unknown>(key: string): Promise<T> {
    const def = settingDef(key);
    if (!def) throw new Error(`unknown setting ${key}`);
    const { saved } = await this.load();
    return settingValue(saved, def, this.fallbackOf(def)) as T;
  }

  /** Every setting with its value, its default, and whether it was changed. */
  async all(): Promise<{ key: string; value: unknown; fallback: unknown; changed: boolean }[]> {
    const { saved } = await this.load();
    return (SETTINGS as readonly SettingDef[]).map((def) => {
      const fallback = this.fallbackOf(def);
      const value = settingValue(saved, def, fallback);
      return { key: def.key, value, fallback, changed: Object.prototype.hasOwnProperty.call(saved, def.key) };
    });
  }

  /** Saves a checked value (or removes it, back to the default) and returns what it was before. */
  async write(key: string, value: unknown | undefined, tx: Prisma.TransactionClient = this.prisma): Promise<unknown> {
    const def = settingDef(key)!;
    // All settings share one JSON value: lock the row so two saves of different settings cannot undo each other.
    await tx.$executeRaw`SELECT 1 FROM "InstanceSettings" WHERE "id" = 1 FOR UPDATE`;
    const row = await tx.instanceSettings.findUnique({ where: { id: 1 }, select: { settings: true } });
    const saved = { ...((row?.settings as Record<string, unknown> | null) ?? {}) };
    const before = settingValue(saved, def, this.fallbackOf(def));
    if (value === undefined) delete saved[key];
    else saved[key] = value;
    const json = saved as Prisma.InputJsonObject;
    await tx.instanceSettings.upsert({ where: { id: 1 }, create: { id: 1, settings: json }, update: { settings: json } });
    this.invalidate();
    return before;
  }

  /** What the sign-in page and every page may read. Nothing in it is secret. */
  async publicSettings(): Promise<PublicSettings & { hasLogo: boolean }> {
    const snap = await this.load();
    const v = <T>(key: string) => {
      const def = settingDef(key)!;
      return settingValue(snap.saved, def, this.fallbackOf(def)) as T;
    };
    return {
      appName: v("ui.app_name"),
      logo: v("ui.logo"),
      hasLogo: snap.hasLogo,
      theme: v("ui.theme"),
      timeZone: v("org.timezone"),
      dateFormat: v("org.date_format"),
      locale: v("org.locale"),
      clipboardSeconds: v("org.clipboard_clear_seconds"),
      passwordMinLength: v("security.password_min_length"),
      trashDays: v("retention.trash_days"),
      mfaRequired: this.config.MFA_REQUIRED,
      registrationOpen: snap.registrationMethods.includes("open"),
    };
  }
}
