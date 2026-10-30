/**
 * Backup schedules as people pick them (every hour, every day at…, every week on…, every month on…) and the cron
 * expression the server stores. Anything else is "Custom", shown and edited as cron.
 */
export type Schedule =
  | { kind: "hourly"; minute: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; weekday: number; hour: number; minute: number }
  | { kind: "monthly"; day: number; hour: number; minute: number }
  | { kind: "custom"; cron: string };

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const num = (s: string, max: number, min = 0): number | null => (/^\d{1,2}$/.test(s) && +s >= min && +s <= max ? +s : null);

export function toCron(s: Schedule): string {
  switch (s.kind) {
    case "hourly":
      return `${s.minute} * * * *`;
    case "daily":
      return `${s.minute} ${s.hour} * * *`;
    case "weekly":
      return `${s.minute} ${s.hour} * * ${s.weekday}`;
    case "monthly":
      return `${s.minute} ${s.hour} ${s.day} * *`;
    case "custom":
      return s.cron.trim();
  }
}

export function fromCron(cron: string): Schedule {
  const f = cron.trim().split(/\s+/);
  if (f.length === 5) {
    const [mi, h, dom, mon, dow] = f as [string, string, string, string, string];
    const minute = num(mi, 59);
    const hour = num(h, 23);
    if (minute !== null && h === "*" && dom === "*" && mon === "*" && dow === "*") return { kind: "hourly", minute };
    if (minute !== null && hour !== null && mon === "*") {
      if (dom === "*" && dow === "*") return { kind: "daily", hour, minute };
      const weekday = num(dow, 6);
      if (dom === "*" && weekday !== null) return { kind: "weekly", weekday, hour, minute };
      const day = num(dom, 28, 1);
      if (day !== null && dow === "*") return { kind: "monthly", day, hour, minute };
    }
  }
  return { kind: "custom", cron: cron.trim() };
}

const hhmm = (h: number, m: number) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;

/** "Every day at 02:00", for a list. The time zone is shown next to it. */
export function describe(cron: string): string {
  const s = fromCron(cron);
  switch (s.kind) {
    case "hourly":
      return s.minute === 0 ? "Every hour, on the hour" : `Every hour at minute ${s.minute}`;
    case "daily":
      return `Every day at ${hhmm(s.hour, s.minute)}`;
    case "weekly":
      return `Every ${WEEKDAYS[s.weekday]} at ${hhmm(s.hour, s.minute)}`;
    case "monthly":
      return `Day ${s.day} of every month at ${hhmm(s.hour, s.minute)}`;
    case "custom":
      return `Custom: ${s.cron}`;
  }
}
