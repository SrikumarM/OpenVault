import { currentBranding } from "./branding";

/**
 * Dates and times in the organization's locale, time zone and date style (Settings → Organization). A bad value from
 * an older setting never breaks a page: the browser's own format is used instead.
 */
type When = string | number | Date;

function intl(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const b = currentBranding();
  try {
    return new Intl.DateTimeFormat(b.locale, { timeZone: b.timeZone, ...options });
  } catch {
    return new Intl.DateTimeFormat(undefined, options);
  }
}

const asDate = (w: When) => (w instanceof Date ? w : new Date(w));

/** A date and a time: "12 Oct 2026, 14:05". */
export function formatDateTime(w: When): string {
  return intl({ dateStyle: currentBranding().dateFormat, timeStyle: "short" }).format(asDate(w));
}

/** A date only: "12 Oct 2026". */
export function formatDate(w: When): string {
  return intl({ dateStyle: currentBranding().dateFormat }).format(asDate(w));
}

/** A time of day: "14:05:09". */
export function formatTime(w: When): string {
  return intl({ timeStyle: "medium" }).format(asDate(w));
}

/** Any other shape (a chart's "Mon", "Oct"), still in the organization's locale and time zone. */
export function formatWith(w: When, options: Intl.DateTimeFormatOptions): string {
  return intl(options).format(asDate(w));
}

/**
 * A time zone and its offset at a given moment (offsets move with summer time): `{ zone: "Asia/Kolkata", offset:
 * "UTC+5:30" }`. Shown next to times, because only those who manage the organization's settings can see which zone
 * it is (ADR-016).
 */
export function timeZoneInfo(zone: string = currentBranding().timeZone, at: When = Date.now()): { zone: string; offset: string } {
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" }).formatToParts(asDate(at)).find((p) => p.type === "timeZoneName")?.value;
    return { zone, offset: (name ?? "GMT").replace(/^GMT/, "UTC") };
  } catch {
    return { zone: "UTC", offset: "UTC" };
  }
}
