"use client";

import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { createContext, useCallback, useContext, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Modal } from "./modal";
import { Button, inputClass } from "./ui";

interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  /** Red button and a warning icon, for things that cannot be undone. */
  destructive?: boolean;
}
interface PromptOptions extends ConfirmOptions {
  label: string;
  type?: "text" | "password";
}
interface Ctx {
  confirm(o: ConfirmOptions): Promise<boolean>;
  /** Resolves with what was typed, or null when cancelled. */
  prompt(o: PromptOptions): Promise<string | null>;
  /** A short message in the corner that goes away by itself. */
  toast(text: string): void;
}

type Open = { kind: "confirm"; o: ConfirmOptions; done: (v: boolean) => void } | { kind: "prompt"; o: PromptOptions; done: (v: string | null) => void };

const DialogsCtx = createContext<Ctx | null>(null);

export function useDialogs(): Ctx {
  const c = useContext(DialogsCtx);
  if (!c) throw new Error("DialogsProvider missing");
  return c;
}

/** In-app replacements for `window.confirm` / `window.prompt`, and a toast stack. */
export function DialogsProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<Open | null>(null);
  const [toasts, setToasts] = useState<{ id: number; text: string }[]>([]);
  const seq = useRef(0);

  const confirm = useCallback((o: ConfirmOptions) => new Promise<boolean>((done) => setOpen({ kind: "confirm", o, done })), []);
  const prompt = useCallback((o: PromptOptions) => new Promise<string | null>((done) => setOpen({ kind: "prompt", o, done })), []);
  const toast = useCallback((text: string) => {
    const id = ++seq.current;
    setToasts((t) => [...t.slice(-2), { id, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);

  function finish(value: boolean | string | null) {
    if (!open) return;
    setOpen(null);
    if (open.kind === "confirm") open.done(value === true);
    else open.done(typeof value === "string" ? value : null);
  }

  const value = useMemo(() => ({ confirm, prompt, toast }), [confirm, prompt, toast]);
  const o = open?.o;

  return (
    <DialogsCtx.Provider value={value}>
      {children}
      {open && o && (
        <Modal
          size="sm"
          title={
            <span className="flex items-center gap-2">
              {o.destructive && <AlertTriangle className="h-5 w-5 text-danger" aria-hidden />}
              {o.title}
            </span>
          }
          label={o.title}
          onClose={() => finish(open.kind === "confirm" ? false : null)}
        >
          <form
            onSubmit={(e: FormEvent<HTMLFormElement>) => {
              e.preventDefault();
              finish(open.kind === "confirm" ? true : String(new FormData(e.currentTarget).get("value") ?? ""));
            }}
            className="space-y-4"
          >
            {o.message && <div className="text-sm text-muted">{o.message}</div>}
            {open.kind === "prompt" && (
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">{open.o.label}</span>
                <input name="value" type={open.o.type ?? "text"} autoFocus required autoComplete={open.o.type === "password" ? "current-password" : "off"} className={inputClass} />
              </label>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="ghost" onClick={() => finish(open.kind === "confirm" ? false : null)}>
                Cancel
              </Button>
              <Button type="submit" variant={o.destructive ? "danger" : "primary"} autoFocus={open.kind === "confirm"}>
                {o.confirmLabel ?? "OK"}
              </Button>
            </div>
          </form>
        </Modal>
      )}
      <div className="pointer-events-none fixed bottom-5 right-5 z-[60] flex flex-col items-end gap-2" aria-live="polite">
        {toasts.map((t) => (
          <p key={t.id} role="status" className="pointer-events-auto flex animate-pop-in items-center gap-2 rounded-xl border border-ok/30 bg-panel px-4 py-2.5 text-sm shadow-lift">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-ok" aria-hidden /> {t.text}
          </p>
        ))}
      </div>
    </DialogsCtx.Provider>
  );
}
