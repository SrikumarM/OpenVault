"use client";

import { clsx } from "clsx";
import { MoreHorizontal, type LucideIcon } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";

export interface MenuEntry {
  label: string;
  icon?: LucideIcon;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** A muted second line, for example the first fields of a template. */
  hint?: string;
  /** Starts a group: a small heading above this entry. */
  section?: string;
  /** Unique key when two entries share a label. */
  id?: string;
}

/** A "..." button that opens a small menu. Arrow keys move, Enter picks, Escape and clicking outside close it. */
export function MenuButton({
  label,
  items,
  className,
  trigger,
  triggerClassName,
}: {
  label: string;
  items: MenuEntry[];
  className?: string;
  /** What the button shows instead of "...", for menus like "New". */
  trigger?: ReactNode;
  triggerClassName?: string;
}) {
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
    // The page scrolling moves the button away from the menu, so close it; scrolling inside a long menu (templates)
    // is just reading it.
    const scrolled = (e: Event) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", outside);
    window.addEventListener("resize", away);
    document.addEventListener("scroll", scrolled, true);
    return () => {
      document.removeEventListener("mousedown", outside);
      window.removeEventListener("resize", away);
      document.removeEventListener("scroll", scrolled, true);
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
          if (below === false && shown.length > 8) setAt({ top: 8, right: Math.max(8, window.innerWidth - r.right) });
          setOpen(!open);
        }}
        className={triggerClassName ?? clsx("grid h-7 w-7 place-items-center rounded-md text-muted transition hover:bg-panel hover:text-brand", open && "bg-panel text-brand")}
      >
        {trigger ?? <MoreHorizontal className="h-4 w-4" aria-hidden />}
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
          className="fixed z-50 max-h-[min(70vh,32rem)] min-w-48 max-w-xs animate-pop-in overflow-auto rounded-2xl bg-panel ring-1 ring-line/80 p-1 shadow-lift"
        >
          {shown.map(({ label: text, icon: Icon, onSelect, danger, disabled, hint, section, id }) => (
            <Fragment key={id ?? text}>
            {section && (
              <p role="presentation" className="px-2.5 pb-1 pt-2 text-[11.5px] font-semibold text-muted first:pt-1">
                {section}
              </p>
            )}
            <button
              type="button"
              role="menuitem"
              disabled={disabled}
              onClick={() => {
                setOpen(false);
                onSelect();
              }}
              // One highlighted item at a time: the pointer moves the focus (as in a native menu), so the first item,
              // focused when the menu opens for the keyboard, is not lit up as well as the one under the mouse.
              onMouseEnter={(e) => !disabled && e.currentTarget.focus({ preventScroll: true })}
              className={clsx(
                "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors focus:outline-none disabled:opacity-40",
                danger ? "text-danger focus:bg-danger-soft" : "text-ink focus:bg-brand-soft",
              )}
            >
              {Icon && <Icon className="h-4 w-4 shrink-0" aria-hidden />}
              {hint ? (
                <span className="min-w-0">
                  <span className="block truncate">{text}</span>
                  <span className="block truncate text-xs text-muted">{hint}</span>
                </span>
              ) : (
                text
              )}
            </button>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
