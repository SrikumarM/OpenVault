import { CronExpressionParser } from "cron-parser";

/** Backups may not run more often than this: a dump of a large database takes minutes and each run is a full copy. */
export const MIN_INTERVAL_MINUTES = 15;

/** The next `count` times after `from`, in the given IANA time zone. Throws on a cron the parser rejects. */
export function nextRuns(cron: string, timeZone: string, count: number, from = new Date()): Date[] {
  const it = CronExpressionParser.parse(cron, { tz: timeZone, currentDate: from });
  return Array.from({ length: count }, () => it.next().toDate());
}

export const nextRun = (cron: string, timeZone: string, from = new Date()): Date => nextRuns(cron, timeZone, 1, from)[0]!;

export const isTimeZone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/**
 * Why this schedule is refused, or null when it is fine. The gap is checked over the next 100 runs, which catches a
 * step like every 5 minutes as well as a list like `0,5,10 * * * *`.
 */
export function scheduleProblem(cron: string, timeZone: string, minMinutes = MIN_INTERVAL_MINUTES): string | null {
  if (!isTimeZone(timeZone)) return "Unknown time zone";
  let runs: Date[];
  try {
    runs = nextRuns(cron, timeZone, 100);
  } catch {
    return "Not a valid schedule (five fields: minute hour day month weekday)";
  }
  for (let i = 1; i < runs.length; i++) {
    if (runs[i]!.getTime() - runs[i - 1]!.getTime() < minMinutes * 60_000) return `Runs may be at most every ${minMinutes} minutes`;
  }
  return null;
}
