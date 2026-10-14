/**
 * The page the app opens on after sign-in and unlock: each person's choice, in this browser (Settings → Preferences),
 * like the theme and font. Overview unless they pick another. A page they may not open (any more) falls back to the
 * first one in their menu, which the frame already does for every page (ADR-015).
 */
export const LANDING_KEY = "pm.landing";
export const DEFAULT_LANDING = "/dashboard";

/** Only an in-app path: never another site, never a protocol-relative URL. */
export const isLandingPath = (v: string | null | undefined): v is string => !!v && /^\/[a-z][a-z0-9/-]*$/.test(v) && !v.startsWith("//");

export function readLanding(): string {
  try {
    const v = window.localStorage.getItem(LANDING_KEY);
    if (isLandingPath(v)) return v;
  } catch {
    // storage blocked: the default
  }
  return DEFAULT_LANDING;
}

/** `null` goes back to the default. */
export function chooseLanding(route: string | null): void {
  try {
    if (route && isLandingPath(route) && route !== DEFAULT_LANDING) window.localStorage.setItem(LANDING_KEY, route);
    else window.localStorage.removeItem(LANDING_KEY);
  } catch {
    // applied next time only if storage works
  }
}
