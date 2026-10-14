"use client";

import { clsx } from "clsx";
import { Globe2 } from "lucide-react";
import { useBranding } from "@/lib/branding";
import { formatDateTime, timeZoneInfo } from "@/lib/format";

type When = string | number | Date;

/**
 * The organization's time zone as a small tag, so anyone reading a time knows which clock it is on (ADR-016). Short:
 * the offset ("UTC+5:30"), with the zone's name on hover; `full`: the name too, for a column or a page header.
 */
export function TimeZoneTag({ at, full = false, className }: { at?: When; full?: boolean; className?: string }) {
  const { timeZone } = useBranding();
  const { zone, offset } = timeZoneInfo(timeZone, at ?? Date.now());
  const text = full && zone !== "UTC" ? `${zone.replace(/_/g, " ")} · ${offset}` : offset;
  return (
    <span
      title={`Times are shown in ${zone} (${offset}), the organization's time zone.`}
      className={clsx("inline-flex items-center gap-1 whitespace-nowrap rounded-md bg-raised px-1.5 py-px align-middle text-[10.5px] font-semibold normal-case tracking-normal text-muted ring-1 ring-line", className)}
    >
      <Globe2 className="h-3 w-3" aria-hidden />
      <span className="sr-only">Time zone: </span>
      {text}
    </span>
  );
}

/** A date and time in the organization's zone, followed by that zone's tag. */
export function When({ at, tag = true, className }: { at: When; tag?: boolean; className?: string }) {
  const iso = (at instanceof Date ? at : new Date(at)).toISOString();
  return (
    <time dateTime={iso} className={clsx("inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5", className)}>
      {formatDateTime(at)}
      {tag && <TimeZoneTag at={at} />}
    </time>
  );
}
