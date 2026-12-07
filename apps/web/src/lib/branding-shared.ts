import type { PublicSettings } from "@pm/validation";
import { withBase } from "./base-path";

/**
 * Branding helpers usable on the server (the root layout's first paint) and in the browser. The React parts are in
 * branding.tsx.
 */
export type Branding = PublicSettings & { hasLogo: boolean };

/** What the app shows until the organization's settings arrive (and if the server cannot be reached). */
export const DEFAULT_BRANDING: Branding = {
  appName: "Open Vault",
  logo: null,
  hasLogo: false,
  theme: "auto",
  timeZone: "UTC",
  dateFormat: "medium",
  locale: "en-GB",
  clipboardSeconds: 30,
  passwordMinLength: 12,
  trashDays: 30,
  mfaRequired: true,
  registrationOpen: false,
};

/** Each person's own theme, in this browser: overrides the organization's default until set back to it. */
export const THEME_KEY = "pm.theme";
export type ThemeChoice = "" | "light" | "dark" | "auto";
/** Each person's interface font and density, in this browser only (Settings → Preferences). */
export const FONT_KEY = "pm.font";
export const DENSITY_KEY = "pm.density";

/**
 * Runs before the page is drawn (inline, with the CSP nonce): applies a person's own theme from this browser, so a
 * dark choice does not flash light first. Kept tiny and free of imports.
 */
export const THEME_BOOT_SCRIPT = `try{var d=document.documentElement,s=localStorage,t=s.getItem("${THEME_KEY}"),f=s.getItem("${FONT_KEY}"),n=s.getItem("${DENSITY_KEY}");if(t==="light"||t==="dark")d.setAttribute("data-theme",t);else if(t==="auto")d.removeAttribute("data-theme");if(f&&/^[a-z-]{2,20}$/.test(f)&&f!=="atkinson")d.setAttribute("data-font",f);if(n==="compact")d.setAttribute("data-density","compact")}catch(e){}`;

/** The picture to show for the logo (same site, so the page's strict image policy allows it), or null for the mark. */
export function logoSrc(b: Pick<Branding, "logo" | "hasLogo">, version = ""): string | null {
  if (!b.logo || b.logo.startsWith("lucide:")) return null;
  return withBase(`/api/v1/branding/logo${version ? `?v=${encodeURIComponent(version)}` : ""}`);
}
