"use client";

import { clsx } from "clsx";
import { X } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A dialog over the page: a title bar, a body that scrolls, and an optional footer. Escape and the backdrop close it,
 * focus moves in when it opens, Tab stays inside, and focus goes back to where it was when it closes.
 * `side` turns it into a panel that slides in from the right, for longer forms. It is drawn at the end of the page, so a
 * dialog opened from inside a panel is not clipped by it.
 */
export function Modal({
  title,
  description,
  onClose,
  children,
  footer,
  size = "md",
  side = false,
  label,
}: {
  title: ReactNode;
  description?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
  side?: boolean;
  /** Accessible name when the title is not plain text. */
  label?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const box = ref.current!;
    // Prefer the first field; fall back to the first button that is not "Close".
    const first = box.querySelector<HTMLElement>("[autofocus], input:not([type=hidden]), select, textarea") ?? box.querySelectorAll<HTMLElement>(FOCUSABLE)[1] ?? box;
    first.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
      }
      if (e.key !== "Tab") return;
      const els = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (!els.length) return;
      const [a, z] = [els[0]!, els[els.length - 1]!];
      if (e.shiftKey && document.activeElement === a) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && document.activeElement === z) {
        e.preventDefault();
        a.focus();
      }
    };
    box.addEventListener("keydown", onKey);
    return () => {
      box.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      before?.focus?.();
    };
  }, []);

  if (typeof document === "undefined") return null;
  return createPortal(
    <div className={clsx("fixed inset-0 z-50 flex", side ? "justify-end" : "items-end justify-center p-0 sm:items-center sm:p-4")}>
      <div className="absolute inset-0 animate-fade-in bg-ink/40 backdrop-blur-[3px]" onClick={onClose} aria-hidden />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={label ? undefined : titleId}
        aria-label={label}
        tabIndex={-1}
        className={clsx(
          "relative flex max-h-[100dvh] w-full flex-col bg-panel shadow-lift ring-1 ring-line/70 focus:outline-none",
          side
            ? "h-full animate-fade-in sm:m-3 sm:h-[calc(100%-1.5rem)] sm:max-w-xl sm:rounded-3xl"
            : clsx("animate-pop-in rounded-t-3xl sm:max-h-[90vh] sm:rounded-3xl", size === "sm" && "sm:max-w-sm", size === "md" && "sm:max-w-lg", size === "lg" && "sm:max-w-3xl"),
        )}
      >
        <div className="flex items-start justify-between gap-3 px-6 pb-3 pt-5">
          <div className="min-w-0">
            <h2 id={titleId} className="text-xl font-extrabold">
              {title}
            </h2>
            {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="-mr-1 grid h-9 w-9 shrink-0 place-items-center rounded-full bg-raised text-muted transition hover:bg-line hover:text-ink">
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-6 pb-6 pt-2">{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-6 py-4">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
