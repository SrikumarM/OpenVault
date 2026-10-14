"use client";

import { clsx } from "clsx";
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from "lucide-react";
import { inputClass } from "@/components/ui";

export const PER_PAGE = [25, 50, 100];

/** Page numbers to show: the first, the last, and two either side of the current one, with gaps between. */
export function pageList(page: number, pages: number): (number | "gap")[] {
  const want = new Set([1, pages, page - 2, page - 1, page, page + 1, page + 2].filter((p) => p >= 1 && p <= pages));
  const sorted = [...want].sort((a, b) => a - b);
  const out: (number | "gap")[] = [];
  sorted.forEach((p, i) => {
    if (i > 0 && p - sorted[i - 1]! > 1) out.push("gap");
    out.push(p);
  });
  return out;
}

const nf = new Intl.NumberFormat();

/** Pages of a long list: first, previous, the numbers, next, last; how many are shown; and how many per page. */
export function Pagination({ page, pages, total, per, shown, onPage, onPer }: { page: number; pages: number; total: number; per: number; shown: number; onPage: (p: number) => void; onPer: (n: number) => void }) {
  const first = total === 0 ? 0 : (page - 1) * per + 1;
  const last = total === 0 ? 0 : first + shown - 1;
  const btn = (label: string, to: number, Icon: typeof ChevronLeft, disabled: boolean) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => onPage(to)}
      className="grid h-9 w-9 place-items-center rounded-lg text-muted ring-1 ring-line transition hover:bg-raised hover:text-ink disabled:pointer-events-none disabled:opacity-40"
    >
      <Icon className="h-4 w-4" aria-hidden />
    </button>
  );
  return (
    <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3">
      <p className="text-sm text-muted" aria-live="polite">
        {total === 0 ? "No events" : `Showing ${nf.format(first)}–${nf.format(last)} of ${nf.format(total)}`}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {btn("First page", 1, ChevronsLeft, page <= 1)}
        {btn("Previous page", page - 1, ChevronLeft, page <= 1)}
        {pageList(page, pages).map((p, i) =>
          p === "gap" ? (
            <span key={`gap-${i}`} className="px-1 text-muted" aria-hidden>
              …
            </span>
          ) : (
            <button
              key={p}
              type="button"
              aria-label={`Page ${p}`}
              aria-current={p === page ? "page" : undefined}
              onClick={() => onPage(p)}
              className={clsx("h-9 min-w-9 rounded-lg px-2.5 text-sm font-semibold tabular-nums transition", p === page ? "bg-brand text-on-brand" : "text-ink ring-1 ring-line hover:bg-raised")}
            >
              {p}
            </button>
          ),
        )}
        {btn("Next page", page + 1, ChevronRight, page >= pages)}
        {btn("Last page", pages, ChevronsRight, page >= pages)}
      </div>
      <label className="flex items-center gap-2 text-sm text-muted">
        Per page
        <select value={per} onChange={(e) => onPer(Number(e.target.value))} className={inputClass + " !w-auto !py-1.5"}>
          {PER_PAGE.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
    </nav>
  );
}
