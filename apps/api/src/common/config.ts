import { z } from "zod";

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),
    /** Where people open the app: scheme, host and port only. A sub-path goes in BASE_PATH. */
    WEB_ORIGIN: z
      .string()
      .url()
      .refine((u) => new URL(u).pathname === "/" && !new URL(u).search, "scheme, host and port only: put a sub-path in BASE_PATH"),
    /**
     * The sub-path the app is served under, e.g. /keepass for https://example.com/keepass. Empty (the default) serves it
     * at the root. Must match the web build's BASE_PATH. Written with or without slashes; stored as "" or "/keepass".
     */
    BASE_PATH: z
      .string()
      .default("")
      .transform((p) => p.trim().replace(/^\/+|\/+$/g, ""))
      .refine((p) => /^([A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*)?$/.test(p), "letters, digits, . _ ~ - and / only")
      .transform((p) => (p ? `/${p}` : "")),
    AUDIT_HMAC_KEY: z.string().min(32),
    /** One-time secret that proves the person running first-run setup controls the server. */
    SETUP_TOKEN: z.string().min(16).optional(),
    /** Optional signed webhook for shipping audit events to a SIEM. Both or neither. */
    AUDIT_FORWARD_URL: z.string().url().optional(),
    AUDIT_FORWARD_SECRET: z.string().min(16).optional(),
    /** WebAuthn relying party. Defaults to the host of WEB_ORIGIN. */
    WEBAUTHN_RP_ID: z.string().min(1).optional(),
    /** Optional email. smtp://user:pass@host:587 (STARTTLS; mandatory in production) or smtps://user:pass@host:465. Both or neither. */
    SMTP_URL: z
      .string()
      .url()
      .refine((u) => u.startsWith("smtp://") || u.startsWith("smtps://"), "must start with smtp:// or smtps://")
      .optional(),
    SMTP_FROM: z.string().min(3).max(200).optional(),
    /** A session that has not been used for this many minutes is ended (0 = only the 12 hour limit applies). */
    SESSION_IDLE_TIMEOUT_MINUTES: z.coerce.number().int().min(0).max(1440).default(60),
    /**
     * Everyone must use two-step verification. People without it set up an authenticator app right after entering
     * their password (at sign-up or at their next sign-in); no session starts before that.
     */
    MFA_REQUIRED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
    /** How many vaults one person can own (template libraries do not count). */
    MAX_VAULTS_PER_USER: z.coerce.number().int().min(1).max(1000).default(50),
    /** How many earlier versions of an item to keep (0 turns history off). */
    ITEM_HISTORY_MAX: z.coerce.number().int().min(0).max(100).default(10),
    /** Days a deleted item stays in the recycle bin before it is erased for good (0 keeps it until someone empties the bin). */
    TRASH_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(30),
    /** Emergency switch: ignore the organization's allowed-address list (Settings → Security), e.g. after a lock-out. */
    IP_ALLOWLIST_DISABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
    /**
     * Proxies in front of the web container that write X-Forwarded-For (an HTTPS proxy). The web container adds no entry
     * of its own, so it does not count. Unset trusts no header: every client is seen as the web container.
     */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).optional(),
  })
  .refine((c) => !!c.SMTP_URL === !!c.SMTP_FROM, {
    path: ["SMTP_URL"],
    message: "SMTP_URL and SMTP_FROM must be set together",
  })
  .refine((c) => !!c.AUDIT_FORWARD_URL === !!c.AUDIT_FORWARD_SECRET, {
    path: ["AUDIT_FORWARD_URL"],
    message: "AUDIT_FORWARD_URL and AUDIT_FORWARD_SECRET must be set together",
  })
  .refine((c) => c.NODE_ENV !== "production" || !c.AUDIT_FORWARD_URL || c.AUDIT_FORWARD_URL.startsWith("https://"), {
    path: ["AUDIT_FORWARD_URL"],
    message: "must use https in production",
  })
  .refine((c) => c.NODE_ENV !== "production" || !!c.SETUP_TOKEN, {
    path: ["SETUP_TOKEN"],
    message: "required in production",
  });

export type AppConfig = z.infer<typeof schema>;

/** The app's address as people open it, without a trailing slash: WEB_ORIGIN plus BASE_PATH. */
export const appUrl = (c: Pick<AppConfig, "WEB_ORIGIN" | "BASE_PATH">): string => new URL(c.WEB_ORIGIN).origin + c.BASE_PATH;

export const APP_CONFIG = Symbol("APP_CONFIG");

/** Fails fast at startup; error messages name the variable but never echo its value. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // Compose passes unset optional variables as empty strings; treat them as absent.
  const present = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  const result = schema.safeParse(present);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${problems.join("\n")}`);
  }
  return result.data;
}
