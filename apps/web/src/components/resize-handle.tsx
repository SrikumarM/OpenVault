"use client";

import { useCallback, useEffect, useState } from "react";

/** A pane width kept per device, within limits. Reading storage can throw (private windows), so it is always guarded. */
export function usePaneWidth(key: string, initial: number, min: number, max: number) {
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    try {
      const v = Number(localStorage.getItem(key));
      if (v >= min && v <= max) setWidth(v);
    } catch {
      /* storage unavailable: keep the default */
    }
  }, [key, min, max]);
  const set = useCallback(
    (w: number) => {
      const next = Math.min(max, Math.max(min, Math.round(w)));
      setWidth(next);
      try {
        localStorage.setItem(key, String(next));
      } catch {
        /* ignore */
      }
    },
    [key, min, max],
  );
  return [width, set] as const;
}

/**
 * A thin draggable divider between two panes. `dir` says which way growing the delta grows the pane
 * (1 for a pane on the left of the handle, -1 for one on the right). Arrow keys work too.
 */
export function ResizeHandle({ label, width, onChange, dir = 1, min, max }: { label: string; width: number; onChange: (w: number) => void; dir?: 1 | -1; min: number; max: number }) {
  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const startX = e.clientX;
    const start = width;
    const move = (ev: PointerEvent) => onChange(start + dir * (ev.clientX - startX));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") onChange(width - dir * 16);
        if (e.key === "ArrowRight") onChange(width + dir * 16);
      }}
      className="group relative hidden w-1.5 shrink-0 cursor-col-resize touch-none lg:block"
    >
      <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-line transition group-hover:w-0.5 group-hover:bg-brand/60 group-focus-visible:w-0.5 group-focus-visible:bg-brand" />
    </div>
  );
}
