"use client";

import { clsx } from "clsx";
import { MoreHorizontal, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export interface MenuEntry {
  label: string;
  icon?: LucideIcon;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}

/** A "..." button that opens a small menu. Arrow keys move, Enter picks, Escape and clicking outside close it. */
export function MenuButton({ label, items, className }: { label: string; items: MenuEntry[]; className?: string }) {
  const [open, setOpen] = useState(false);
  // Fixed position under the button, so a menu inside a scrolling list is never cut off.
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const first = box.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not([disabled])");
    first?.focus({ preventScroll: true });
    const outside = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const away = () => setOpen(false);
    document.addEventListener("mousedown", outside);
    window.addEventListener("resize", away);
    document.addEventListener("scroll", away, true);
    return () => {
      document.removeEventListener("mousedown", outside);
      window.removeEventListener("resize", away);
      document.removeEventListener("scroll", away, true);
    };
  }, [open]);

  const shown = items.filter(Boolean);
  if (!shown.length) return null;

  return (
    <div ref={box} className={clsx("relative", className)}>
      <button
        ref={btn}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          const below = window.innerHeight - r.bottom > 260;
          setAt({ top: below ? r.bottom + 4 : Math.max(8, r.top - 4 - 40 * shown.length), right: Math.max(8, window.innerWidth - r.right) });
          setOpen(!open);
        }}
        className={clsx("grid h-7 w-7 place-items-center rounded-md text-muted transition hover:bg-panel hover:text-brand", open && "bg-panel text-brand")}
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={label}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            const els = [...(box.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not([disabled])") ?? [])];
            const i = els.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === "ArrowDown") els[(i + 1) % els.length]?.focus();
            else if (e.key === "ArrowUp") els[(i - 1 + els.length) % els.length]?.focus();
            else if (e.key === "Escape" || e.key === "Tab") {
              setOpen(false);
              if (e.key === "Escape") btn.current?.focus();
            } else return;
            e.preventDefault();
          }}
          style={at ? { top: at.top, right: at.right } : undefined}
          className="fixed z-50 min-w-48 animate-pop-in rounded-xl border border-line bg-panel p-1 shadow-lift"
        >
          {shown.map(({ label: text, icon: Icon, onSelect, danger, disabled }) => (
            <button
              key={text}
              type="button"
              role="menuitem"
              disabled={disabled}
              onClick={() => {
                setOpen(false);
                onSelect();
              }}
              className={clsx(
                "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition focus:outline-none disabled:opacity-40",
                danger ? "text-danger hover:bg-danger-soft focus:bg-danger-soft" : "text-ink hover:bg-brand-soft focus:bg-brand-soft",
              )}
            >
              {Icon && <Icon className="h-4 w-4 shrink-0" aria-hidden />}
              {text}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
