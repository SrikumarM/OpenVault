import { clsx } from "clsx";
import { ArrowUpRight, type LucideIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

/**
 * One headline figure: a label, the number, a line about it, and an icon or a small chart. With `href` the whole tile
 * is a link to the list behind the number.
 */
export function Tile({ label, value, foot, icon: Icon, tone, extra, href }: { label: string; value: ReactNode; foot: ReactNode; icon?: LucideIcon; tone?: string; extra?: ReactNode; href?: string }) {
  const body = (
    <>
      <div className="flex items-start justify-between gap-3">
        <p className="text-[13px] font-semibold text-muted">{label}</p>
        {extra ??
          (Icon && (
            <span className={clsx("grid h-9 w-9 place-items-center rounded-xl", tone)}>
              <Icon className="h-[18px] w-[18px]" aria-hidden />
            </span>
          ))}
      </div>
      <div>
        <p className="text-[32px] font-extrabold leading-none tabular-nums tracking-tight">{value}</p>
        <p className="mt-2 flex items-center justify-between gap-2 text-xs text-muted">
          <span>{foot}</span>
          {href && <ArrowUpRight className="h-4 w-4 shrink-0 text-muted transition group-hover:text-brand" aria-hidden />}
        </p>
      </div>
    </>
  );
  if (href)
    return (
      <Link href={href} aria-label={`${label}: ${typeof value === "number" ? value : ""}, see them in Users`} className="surface group flex flex-col justify-between gap-4 p-5 transition hover:shadow-lift hover:ring-brand/40">
        {body}
      </Link>
    );
  return <div className="surface flex flex-col justify-between gap-4 p-5">{body}</div>;
}
