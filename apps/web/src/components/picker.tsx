"use client";

import { clsx } from "clsx";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { inputClass } from "./ui";

export interface PickerOption {
  value: string;
  label: string;
  /** A second line, smaller (what a role or a font is like). */
  hint?: string;
  /** For example a font, to show the option in it. */
  style?: CSSProperties;
  disabled?: boolean;
}

/**
 * A dropdown that holds many options in little space: a button showing what is chosen, then a list with a search box.
 * `multiple` gives checkboxes (roles, permissions); otherwise one choice closes it (a font). Escape or a click outside
 * closes it.
 */
export function Picker({
  label,
  options,
  value,
  onChange,
  multiple = false,
  placeholder = "Choose…",
  searchPlaceholder = "Search",
  disabled = false,
  footer,
  className,
}: {
  label: string;
  options: PickerOption[];
  value: string[];
  onChange: (v: string[]) => void;
  multiple?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
  disabled?: boolean;
  /** Under the list (for example "3 selected" and a button). */
  footer?: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const listId = useId();
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  useEffect(() => {
    if (!open) setQ("");
  }, [open]);

  const chosen = options.filter((o) => value.includes(o.value));
  const needle = q.trim().toLowerCase();
  const shown = useMemo(() => options.filter((o) => !needle || `${o.label} ${o.value} ${o.hint ?? ""}`.toLowerCase().includes(needle)), [options, needle]);
  const toggle = (v: string) => {
    if (!multiple) {
      onChange([v]);
      setOpen(false);
      return;
    }
    onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v]);
  };

  return (
    <div ref={box} className={clsx("relative", className)}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={label}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className={clsx(inputClass, "flex min-h-10 items-center gap-2 text-left disabled:opacity-60")}
      >
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {chosen.length === 0 ? (
            <span className="text-muted">{placeholder}</span>
          ) : multiple ? (
            <>
              {chosen.slice(0, 3).map((o) => (
                <span key={o.value} className="inline-flex max-w-[12rem] items-center truncate rounded-md bg-brand-soft px-1.5 py-0.5 text-xs font-semibold text-brand">
                  {o.label}
                </span>
              ))}
              {chosen.length > 3 && <span className="text-xs font-semibold text-muted">+{chosen.length - 3} more</span>}
            </>
          ) : (
            <span className="truncate" style={chosen[0]!.style}>
              {chosen[0]!.label}
            </span>
          )}
        </span>
        <ChevronDown className={clsx("h-4 w-4 shrink-0 text-muted transition", open && "rotate-180")} aria-hidden />
      </button>
      {open && (
        <div className="absolute left-0 right-0 z-40 mt-1.5 min-w-64 animate-pop-in overflow-hidden rounded-2xl bg-panel shadow-lift ring-1 ring-line">
          <div className="border-b border-line p-2">
            <label className="relative block">
              <span className="sr-only">{searchPlaceholder}</span>
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden />
              <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={searchPlaceholder} className={inputClass + " !py-1.5 pl-8 text-sm"} />
            </label>
          </div>
          <ul id={listId} role="listbox" aria-label={label} aria-multiselectable={multiple || undefined} className="max-h-72 overflow-auto p-1">
            {shown.length === 0 && <li className="px-3 py-2 text-sm text-muted">Nothing matches.</li>}
            {shown.map((o) => {
              const on = value.includes(o.value);
              return (
                <li key={o.value} role="option" aria-selected={on} aria-disabled={o.disabled || undefined}>
                  <button
                    type="button"
                    disabled={o.disabled}
                    onClick={() => toggle(o.value)}
                    className={clsx("flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-sm transition disabled:opacity-50", on ? "bg-brand-soft" : "hover:bg-raised")}
                  >
                    {multiple ? (
                      <span aria-hidden className={clsx("mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded border", on ? "border-brand bg-brand text-on-brand" : "border-line bg-panel")}>
                        {on && <Check className="h-3 w-3" />}
                      </span>
                    ) : (
                      <Check aria-hidden className={clsx("mt-0.5 h-4 w-4 shrink-0", on ? "text-brand" : "invisible")} />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium" style={o.style}>
                        {o.label}
                      </span>
                      {o.hint && <span className="block text-xs leading-snug text-muted">{o.hint}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {(multiple || footer) && (
            <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-2 text-xs text-muted">
              {multiple && <span>{value.length} selected</span>}
              <span className="flex items-center gap-2">
                {multiple && value.length > 0 && (
                  <button type="button" onClick={() => onChange([])} className="inline-flex items-center gap-1 font-semibold hover:text-ink">
                    <X className="h-3 w-3" aria-hidden /> Clear
                  </button>
                )}
                {footer}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
