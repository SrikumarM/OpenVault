/**
 * Which backups a retention policy keeps (ADR-019 §6). A file is kept when any rule keeps it; the newest `minKeep`
 * always stay. Days, weeks and months are counted in UTC, like the timestamps in the file names.
 */
export interface RetentionRules {
  keepLast?: number | null;
  keepDays?: number | null;
  keepDaily?: number | null;
  keepWeekly?: number | null;
  keepMonthly?: number | null;
  minKeep: number;
}

const day = (d: Date) => d.toISOString().slice(0, 10);
const month = (d: Date) => d.toISOString().slice(0, 7);
/** ISO week, e.g. 2026-W44. */
function week(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const first = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${Math.ceil(((t.getTime() - first.getTime()) / 86_400_000 + 1) / 7)}`;
}

/** The newest backup of each of the last `n` distinct periods. */
function newestPer<T extends { startedAt: Date }>(runs: T[], n: number | null | undefined, period: (d: Date) => string, keep: Set<T>): void {
  if (!n) return;
  const seen = new Set<string>();
  for (const r of runs) {
    const p = period(r.startedAt);
    if (seen.has(p)) continue;
    if (seen.size >= n) break;
    seen.add(p);
    keep.add(r);
  }
}

/** Splits successful backups into those to keep and those to delete. */
export function selectForDeletion<T extends { startedAt: Date }>(runs: T[], rules: RetentionRules, now = new Date()): { keep: T[]; remove: T[] } {
  const sorted = [...runs].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  const keep = new Set<T>(sorted.slice(0, Math.max(1, rules.minKeep)));
  if (rules.keepLast) sorted.slice(0, rules.keepLast).forEach((r) => keep.add(r));
  if (rules.keepDays) {
    const cutoff = now.getTime() - rules.keepDays * 86_400_000;
    sorted.filter((r) => r.startedAt.getTime() >= cutoff).forEach((r) => keep.add(r));
  }
  newestPer(sorted, rules.keepDaily, day, keep);
  newestPer(sorted, rules.keepWeekly, week, keep);
  newestPer(sorted, rules.keepMonthly, month, keep);
  return { keep: sorted.filter((r) => keep.has(r)), remove: sorted.filter((r) => !keep.has(r)) };
}
