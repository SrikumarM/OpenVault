"use client";

import { clsx } from "clsx";
import { Search, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { inputClass } from "./ui";

export interface SectionItem<K extends string> {
  key: K;
  label: string;
  icon: LucideIcon;
  /** A count after the label (people in a list), when it helps. */
  count?: number;
  /** A short tag after the label (who a settings section applies to). */
  tag?: string;
}

/**
 * A page split into sections: a list down the left (a scrolling row on a phone), optionally with a search box above
 * it, and the chosen section beside it. Used by Settings and Users instead of tabs.
 */
export function SectionLayout<K extends string>({
  label,
  items,
  value,
  onChange,
  search,
  children,
}: {
  label: string;
  items: readonly SectionItem<K>[];
  /** null while a search shows results from every section. */
  value: K | null;
  onChange: (k: K) => void;
  search?: { value: string; onChange: (v: string) => void; placeholder: string };
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <div className="space-y-3 lg:sticky lg:top-20">
        {search && (
          <label className="relative block">
            <span className="sr-only">{search.placeholder}</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden />
            <input type="search" value={search.value} onChange={(e) => search.onChange(e.target.value)} placeholder={search.placeholder} className={inputClass + " pl-9"} />
          </label>
        )}
        <nav aria-label={label} className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 lg:flex-col lg:overflow-visible lg:pb-0">
          {items.map((it) => {
            const active = value === it.key;
            return (
              <button
                key={it.key}
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => onChange(it.key)}
                className={clsx(
                  "flex shrink-0 items-center gap-2.5 whitespace-nowrap rounded-xl px-3 py-2 text-left text-[13.5px] font-medium transition",
                  active ? "bg-brand-soft font-semibold text-brand" : "text-ink/80 hover:bg-raised hover:text-ink",
                )}
              >
                <it.icon className={clsx("h-4 w-4 shrink-0", active ? "text-brand" : "text-muted")} aria-hidden />
                <span className="flex-1">{it.label}</span>
                {it.tag && <span aria-hidden title={it.tag === "You" ? "Applies only to you" : "Applies to the whole organization"} className={clsx("rounded-md px-1.5 py-px text-[10.5px] font-semibold", it.tag === "You" ? "bg-ok-soft text-ok" : "bg-info-soft text-info")}>{it.tag}</span>}
                {it.count !== undefined && <span className={clsx("rounded-full px-1.5 text-[11.5px] font-semibold tabular-nums", active ? "bg-panel text-brand" : "bg-raised text-muted")}>{it.count}</span>}
              </button>
            );
          })}
        </nav>
      </div>
      <div className="min-w-0 space-y-5">{children}</div>
    </div>
  );
}

/** The panel for one section: a heading with a count, and its rows divided by hairlines. */
export function SectionPanel({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="surface overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3.5 sm:px-6">
        <h2 className="font-semibold">{title}</h2>
        {meta && <span className="text-xs text-muted">{meta}</span>}
      </div>
      <div className="divide-y divide-line">{children}</div>
    </section>
  );
}
