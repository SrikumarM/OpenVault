import { DEFAULT_BRANDING, type Branding } from "./branding-shared";

/**
 * The organization's public settings, read by the web server for the first paint (name in the tab, theme, font and
 * density on <html>), so pages do not flash the defaults. Falls back to the defaults if the API is not reachable.
 */
export async function loadPublicSettings(): Promise<Branding> {
  const origin = process.env.API_ORIGIN ?? "http://localhost:4000";
  try {
    const res = await fetch(`${origin}/api/v1/settings/public`, { cache: "no-store", signal: AbortSignal.timeout(2500) });
    if (!res.ok) return DEFAULT_BRANDING;
    return { ...DEFAULT_BRANDING, ...((await res.json()) as Partial<Branding>) };
  } catch {
    return DEFAULT_BRANDING;
  }
}
