import { z } from "zod";

/**
 * The organization's settings, declared once (docs/adr/011-organization-settings-and-branding.md). The server checks
 * values and permissions with this list; the browser builds the Settings page from it. Values that are not set use
 * the fallback (or, for the three that were environment variables, the server's configured value).
 */

export type SettingSection = "organization" | "branding" | "security" | "retention";

export type SettingInput =
  | { kind: "select"; options: readonly (readonly [string, string])[] }
  | { kind: "number"; min: number; max: number; unit: string; zeroLabel?: string }
  | { kind: "text"; placeholder?: string; maxLength: number }
  | { kind: "list"; placeholder: string; max: number }
  | { kind: "logo" }
  /** An IANA time zone, picked from the list this browser knows. */
  | { kind: "timezone" }
  /** One of FONTS, shown as samples set in each font. */
  | { kind: "font" };

export interface SettingDef<T = unknown> {
  key: string;
  section: SettingSection;
  label: string;
  help: string;
  schema: z.ZodType<T>;
  fallback: T;
  /** Who may change it (also through a role or a per-person rule). */
  permission: string;
  /** Shown to the sign-in page and everyone signed in. Nothing secret may be public. */
  public?: boolean;
  input: SettingInput;
}

const def = <T>(d: SettingDef<T>): SettingDef<T> => d;

const validIn = (test: () => unknown): boolean => {
  try {
    test();
    return true;
  } catch {
    return false;
  }
};

export const timeZoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((tz) => validIn(() => new Intl.DateTimeFormat("en", { timeZone: tz })), "Not a time zone this server knows");
export const localeSchema = z
  .string()
  .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/, "Use a language tag like en-GB")
  .refine((l) => validIn(() => new Intl.DateTimeFormat(l)), "Not a language tag this server knows");

/** An origin: scheme and host (and port), nothing after it. */
export function parseOrigin(text: string): string | null {
  const t = text.trim();
  if (!/^https?:\/\//i.test(t)) return null;
  try {
    const u = new URL(t);
    if (u.pathname !== "/" || u.search || u.hash || u.username || u.password) return null;
    if (t.replace(/\/$/, "").toLowerCase() !== u.origin.toLowerCase()) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function ipv4(text: string): boolean {
  const parts = text.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255 && (p === "0" || !p.startsWith("0")));
}
function ipv6(text: string): boolean {
  if (!text.includes(":") || !/^[0-9a-fA-F:.]+$/.test(text)) return false;
  try {
    return new URL(`http://[${text}]/`).hostname.length > 2;
  } catch {
    return false;
  }
}

/** An IP address, or a network in CIDR notation ("10.0.0.0/8", "2001:db8::/32"), written the way it was typed. */
export function parseIpRange(text: string): { address: string; prefix: number | null; family: 4 | 6 } | null {
  const t = text.trim();
  const [address, bits, extra] = t.split("/");
  if (!address || extra !== undefined) return null;
  const family = ipv4(address) ? 4 : ipv6(address) ? 6 : null;
  if (!family) return null;
  if (bits === undefined) return { address, prefix: null, family };
  if (!/^\d{1,3}$/.test(bits)) return null;
  const prefix = Number(bits);
  if (prefix > (family === 4 ? 32 : 128)) return null;
  return { address, prefix, family };
}

const originList = z
  .array(z.string().refine((o) => parseOrigin(o) === o, "Write an origin like https://tools.example.com (no path)"))
  .max(20)
  .refine((l) => new Set(l).size === l.length, "Listed twice");
const ipList = z
  .array(z.string().refine((r) => !!parseIpRange(r), "Write an address like 203.0.113.7 or a network like 10.0.0.0/8"))
  .max(100)
  .refine((l) => new Set(l).size === l.length, "Listed twice");

/** "lucide:<Name>" (built in), "org:<icon id>" (the icon library) or "upload" (a picture uploaded for the logo). */
export const logoRefSchema = z.union([
  z.string().regex(/^lucide:[A-Za-z0-9]{1,40}$/),
  z.string().regex(/^org:[0-9a-f-]{36}$/),
  z.literal("upload"),
  z.null(),
]);

/**
 * The interface fonts, each person's choice in Preferences (all self-hosted; a browser downloads only the one in use).
 * [key, name, what it is like].
 */
export const FONTS = [
  ["atkinson", "Atkinson Hyperlegible", "The default: made for legibility, every letter distinct"],
  ["inter", "Inter", "Neutral and precise, the workhorse of product interfaces"],
  ["manrope", "Manrope", "Modern geometric with soft, open shapes"],
  ["plus-jakarta", "Plus Jakarta Sans", "Crisp and contemporary, a little warmer"],
  ["dm-sans", "DM Sans", "Low contrast and compact, clean at small sizes"],
  ["outfit", "Outfit", "Geometric and confident, great for headings"],
  ["sora", "Sora", "Wide and technical, a premium feel"],
  ["figtree", "Figtree", "Friendly and clear, slightly rounded"],
  ["urbanist", "Urbanist", "Elegant low-contrast geometry"],
  ["lexend", "Lexend", "Wide letter spacing, easy on long reading"],
  ["ibm-plex", "IBM Plex Sans", "Engineered, corporate and calm"],
  ["space-grotesk", "Space Grotesk", "Distinctive, slightly quirky, technical"],
  ["geist", "Geist", "Swiss precision, sharp and modern"],
  ["poppins", "Poppins", "Round geometric, friendly and bold"],
  ["montserrat", "Montserrat", "Urban and wide, strong headings"],
  ["work-sans", "Work Sans", "Grotesque, relaxed and readable"],
  ["rubik", "Rubik", "Slightly rounded corners, soft and modern"],
  ["nunito-sans", "Nunito Sans", "Balanced and gentle"],
  ["source-sans", "Source Sans 3", "Classic and clear, made for user interfaces"],
  ["albert-sans", "Albert Sans", "Scandinavian geometric, clean"],
  ["onest", "Onest", "Contemporary and compact"],
  ["instrument-sans", "Instrument Sans", "Refined, slightly condensed"],
  ["system", "This device's font", "Whatever the operating system uses (Segoe UI, San Francisco…)"],
] as const;
export type FontKey = (typeof FONTS)[number][0];

/** Who may see a section of Settings without changing it (ADR-018). Changing a setting takes its own `permission`. */
export const SECTION_VIEW: Readonly<Record<SettingSection, string>> = {
  organization: "settings.organization.view",
  branding: "settings.branding.view",
  security: "settings.security.view",
  retention: "settings.retention.view",
};

export const SETTINGS = [
  // ---- Organization ----
  def({
    key: "org.timezone",
    section: "organization",
    label: "Time zone",
    help: "Dates and times in the app and in downloads use it.",
    schema: timeZoneSchema,
    fallback: "UTC",
    permission: "organization.update",
    public: true,
    input: { kind: "timezone" },
  }),
  def({
    key: "org.date_format",
    section: "organization",
    label: "Date format",
    help: "How much of a date is written out.",
    schema: z.enum(["short", "medium", "long"]),
    fallback: "medium" as "short" | "medium" | "long",
    permission: "organization.update",
    public: true,
    input: {
      kind: "select",
      options: [
        ["short", "Short (12/10/2026)"],
        ["medium", "Medium (12 Oct 2026)"],
        ["long", "Long (12 October 2026)"],
      ],
    },
  }),
  def({
    key: "org.locale",
    section: "organization",
    label: "Locale",
    help: "The language and region for dates and numbers, as a tag like en-GB or en-US.",
    schema: localeSchema,
    fallback: "en-GB",
    permission: "organization.update",
    public: true,
    input: { kind: "text", placeholder: "en-GB", maxLength: 35 },
  }),
  def({
    key: "org.clipboard_clear_seconds",
    section: "organization",
    label: "Clear the clipboard after",
    help: "A copied password is removed from the clipboard after this many seconds (if it is still there). 0 leaves it.",
    schema: z.number().int().min(0).max(600),
    fallback: 30,
    permission: "organization.update",
    public: true,
    input: { kind: "number", min: 0, max: 600, unit: "seconds", zeroLabel: "Never clear" },
  }),

  // ---- Branding and display ----
  def({
    key: "ui.app_name",
    section: "branding",
    label: "Application name",
    help: "Shown in the menu, on the sign-in page and in the browser tab.",
    schema: z
      .string()
      .min(1)
      .max(60)
      .refine((s) => s === s.trim(), "No space at the start or end"),
    fallback: "Open Vault",
    permission: "settings.branding.manage",
    public: true,
    input: { kind: "text", maxLength: 60 },
  }),
  def({
    key: "ui.logo",
    section: "branding",
    label: "Logo",
    help: "Shown next to the name and as the browser tab icon. Upload a picture or pick one of the icons.",
    schema: logoRefSchema,
    fallback: null as string | null,
    permission: "settings.branding.manage",
    public: true,
    input: { kind: "logo" },
  }),
  def({
    key: "ui.theme",
    section: "branding",
    label: "Default theme",
    help: "What people see until they choose their own in Preferences. Automatic follows the device.",
    schema: z.enum(["light", "dark", "auto"]),
    fallback: "auto" as "light" | "dark" | "auto",
    permission: "settings.branding.manage",
    public: true,
    input: {
      kind: "select",
      options: [
        ["auto", "Automatic (follows the device)"],
        ["light", "Light"],
        ["dark", "Dark"],
      ],
    },
  }),

  // ---- Security ----
  def({
    key: "security.password_min_length",
    section: "security",
    label: "Minimum password length",
    help: "Applies to new and changed account passwords. Checked on the device (the server never sees a password).",
    schema: z.number().int().min(8).max(128),
    fallback: 12,
    permission: "security.manage",
    public: true,
    input: { kind: "number", min: 8, max: 128, unit: "characters" },
  }),
  def({
    key: "security.login_attempts_per_minute",
    section: "security",
    label: "Sign-in attempts per minute",
    help: "From one IP address, right or wrong. Beyond this the address must wait for the cooling period below.",
    schema: z.number().int().min(3).max(600),
    fallback: 30,
    permission: "security.manage",
    input: { kind: "number", min: 3, max: 600, unit: "per minute" },
  }),
  def({
    key: "security.login_block_minutes",
    section: "security",
    label: "Cooling period for an address",
    help: "How long an address that went over the limit has to wait before it may try again. 0 lets it try again when the minute is over.",
    schema: z.number().int().min(0).max(1440),
    fallback: 5,
    permission: "security.manage",
    input: { kind: "number", min: 0, max: 1440, unit: "minutes", zeroLabel: "Next minute" },
  }),
  def({
    key: "security.lockout_attempts",
    section: "security",
    label: "Wrong passwords before an account is locked",
    help: "Failed sign-ins for one account, from any address, within the time below. 0 never locks an account (only the address limit applies).",
    schema: z.number().int().min(0).max(100),
    fallback: 8,
    permission: "security.manage",
    input: { kind: "number", min: 0, max: 100, unit: "wrong passwords", zeroLabel: "Never lock" },
  }),
  def({
    key: "security.lockout_window_minutes",
    section: "security",
    label: "Counted within",
    help: "Wrong passwords older than this no longer count. A successful sign-in starts the count again.",
    schema: z.number().int().min(1).max(1440),
    fallback: 15,
    permission: "security.manage",
    input: { kind: "number", min: 1, max: 1440, unit: "minutes" },
  }),
  def({
    key: "security.lockout_minutes",
    section: "security",
    label: "Lock the account for",
    help: "The cooling period for a locked account: no sign-in, even with the right password, until it ends. An administrator can end it sooner in Users.",
    schema: z.number().int().min(1).max(1440),
    fallback: 15,
    permission: "security.manage",
    input: { kind: "number", min: 1, max: 1440, unit: "minutes" },
  }),
  def({
    key: "security.background_lock_minutes",
    section: "security",
    label: "Lock tabs in the background after",
    help: "Applies to everyone: a tab that has been in the background this long locks the vault. People may choose a shorter time, never a longer one or off. 0 leaves it to each person.",
    schema: z.number().int().min(0).max(1440),
    fallback: 0,
    permission: "security.manage",
    input: { kind: "number", min: 0, max: 1440, unit: "minutes", zeroLabel: "Each person decides" },
  }),
  def({
    key: "security.trust_browser_days",
    section: "security",
    label: "Trust a browser for",
    help: "After a correct password and two-step code, people may choose to trust their browser: signing in there then asks for the password but not the code, for this many days. 0 never offers it.",
    schema: z.number().int().min(0).max(90),
    fallback: 30,
    permission: "security.manage",
    input: { kind: "number", min: 0, max: 90, unit: "days", zeroLabel: "Never offer it" },
  }),
  def({
    key: "security.cors_origins",
    section: "security",
    label: "Allowed CORS origins",
    help: "Other websites allowed to call the API from a browser. Empty means only this app.",
    schema: originList,
    fallback: [] as string[],
    permission: "security.manage",
    input: { kind: "list", placeholder: "https://tools.example.com", max: 20 },
  }),
  def({
    key: "security.ip_allowlist",
    section: "security",
    label: "Allowed IP addresses",
    help: "Addresses or networks (CIDR) that may use the app, sign-in included. Empty allows everyone. You cannot save a list that leaves out your own address.",
    schema: ipList,
    fallback: [] as string[],
    permission: "security.manage",
    input: { kind: "list", placeholder: "203.0.113.0/24", max: 100 },
  }),

  // ---- Data retention ----
  def({
    key: "retention.item_history",
    section: "retention",
    label: "Item history",
    help: "How many earlier versions of each item to keep. 0 turns history off.",
    schema: z.number().int().min(0).max(100),
    fallback: 10,
    permission: "logs.manage_retention",
    input: { kind: "number", min: 0, max: 100, unit: "versions", zeroLabel: "Off" },
  }),
  def({
    key: "retention.trash_days",
    section: "retention",
    label: "Recycle bin",
    help: "Days a deleted item or folder can still be restored. 0 keeps it until someone empties the bin.",
    schema: z.number().int().min(0).max(3650),
    fallback: 30,
    permission: "logs.manage_retention",
    public: true,
    input: { kind: "number", min: 0, max: 3650, unit: "days", zeroLabel: "Until emptied" },
  }),
  def({
    key: "retention.session_idle_minutes",
    section: "retention",
    label: "End unused sessions after",
    help: "A sign-in that has not been used for this long ends. 0 leaves only the 12-hour limit.",
    schema: z.number().int().min(0).max(1440),
    fallback: 60,
    permission: "logs.manage_retention",
    input: { kind: "number", min: 0, max: 1440, unit: "minutes", zeroLabel: "12 hours only" },
  }),
] as const;

export type SettingKey = (typeof SETTINGS)[number]["key"];
export const SETTING_KEYS = SETTINGS.map((s) => s.key) as SettingKey[];

export function settingDef(key: string): SettingDef | undefined {
  return (SETTINGS as readonly SettingDef[]).find((s) => s.key === key);
}

/** The value of a setting from a saved object: the saved value when it is still valid, otherwise the fallback. */
export function settingValue<T>(saved: Record<string, unknown> | null | undefined, d: SettingDef<T>, fallback: T = d.fallback): T {
  if (saved && Object.prototype.hasOwnProperty.call(saved, d.key)) {
    const r = d.schema.safeParse(saved[d.key]);
    if (r.success) return r.data;
  }
  return fallback;
}

export const settingUpdateSchema = z.object({ value: z.unknown() }).strict();

/** What the sign-in page and every signed-in page may read. */
export interface PublicSettings {
  appName: string;
  logo: string | null;
  theme: "light" | "dark" | "auto";
  timeZone: string;
  dateFormat: "short" | "medium" | "long";
  locale: string;
  clipboardSeconds: number;
  passwordMinLength: number;
  trashDays: number;
  mfaRequired: boolean;
  registrationOpen: boolean;
}
