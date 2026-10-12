import { clsx } from "clsx";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/** One headline figure: a label, the number, a line about it, and an icon or a small chart. */
export function Tile({ label, value, foot, icon: Icon, tone, extra }: { label: string; value: ReactNode; foot: ReactNode; icon?: LucideIcon; tone?: string; extra?: ReactNode }) {
  return (
    <div className="surface flex flex-col justify-between gap-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <p className="text-[13px] font-semibold text-muted">{label}</p>
        {extra ?? (Icon && (
          <span className={clsx("grid h-9 w-9 place-items-center rounded-xl", tone)}>
            <Icon className="h-[18px] w-[18px]" aria-hidden />
          </span>
        ))}
      </div>
      <div>
        <p className="text-[32px] font-extrabold leading-none tabular-nums tracking-tight">{value}</p>
        <p className="mt-2 text-xs text-muted">{foot}</p>
      </div>
    </div>
  );
}
