"use client";

import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Modal } from "./modal";
import { Button, inputClass } from "./ui";

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  /** Red button and a warning icon, for things that cannot be undone. */
  destructive?: boolean;
}
export interface PromptOptions extends ConfirmOptions {
  label: string;
  type?: "text" | "password";
  hint?: ReactNode;
  autoComplete?: string;
  /**
   * Runs on submit while the dialog shows that it is busy. Returning a message keeps the dialog open and shows it (a
   * wrong password, say); returning nothing closes the dialog and the prompt resolves with what was typed. Throwing
   * closes it and rejects the prompt.
   */
  onSubmit?: (value: string) => Promise<string | null | void>;
}
interface Ctx {
  confirm(o: ConfirmOptions): Promise<boolean>;
  /** Resolves with what was typed, or null when cancelled. */
  prompt(o: PromptOptions): Promise<string | null>;
  /** A short message in the corner that goes away by itself. */
  toast(text: string): void;
}

type Entry = { id: number } & (
  | { kind: "confirm"; o: ConfirmOptions; done: (v: boolean) => void }
  | { kind: "prompt"; o: PromptOptions; done: (v: string | null) => void; fail: (e: unknown) => void }
);

const DialogsCtx = createContext<Ctx | null>(null);

export function useDialogs(): Ctx {
  const c = useContext(DialogsCtx);
  if (!c) throw new Error("DialogsProvider missing");
  return c;
}

/**
 * In-app replacements for `window.confirm` / `window.prompt`, and a toast stack. Dialogs asked for while one is open
 * wait their turn (first come, first shown), so no caller is left waiting on a dialog that was replaced.
 */
export function DialogsProvider({ children }: { children: ReactNode }) {
  const [queue, setQueue] = useState<Entry[]>([]);
  const [toasts, setToasts] = useState<{ id: number; text: string }[]>([]);
  const seq = useRef(0);

  const confirm = useCallback((o: ConfirmOptions) => new Promise<boolean>((done) => setQueue((q) => [...q, { id: ++seq.current, kind: "confirm", o, done }])), []);
  const prompt = useCallback(
    (o: PromptOptions) => new Promise<string | null>((done, fail) => setQueue((q) => [...q, { id: ++seq.current, kind: "prompt", o, done, fail }])),
    [],
  );
  const toast = useCallback((text: string) => {
    const id = ++seq.current;
    setToasts((t) => [...t.slice(-2), { id, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);

  const close = useCallback((id: number) => setQueue((q) => q.filter((e) => e.id !== id)), []);
  const value = useMemo(() => ({ confirm, prompt, toast }), [confirm, prompt, toast]);
  const current = queue[0];

  return (
    <DialogsCtx.Provider value={value}>
      {children}
      {current && <DialogView key={current.id} entry={current} close={() => close(current.id)} />}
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

/** One dialog. Its own busy and error state, so a wrong password is said inside it instead of on the page behind. */
function DialogView({ entry, close }: { entry: Entry; close: () => void }) {
  const o = entry.o;
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (error) input.current?.select();
  }, [error]);

  function cancel() {
    if (busy) return;
    close();
    if (entry.kind === "confirm") entry.done(false);
    else entry.done(null);
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (entry.kind === "confirm") {
      close();
      return entry.done(true);
    }
    const typed = String(new FormData(e.currentTarget).get("value") ?? "");
    if (!entry.o.onSubmit) {
      close();
      return entry.done(typed);
    }
    setBusy(true);
    setError(null);
    try {
      const problem = await entry.o.onSubmit(typed);
      if (problem) {
        setError(problem);
        setBusy(false);
        input.current?.focus();
        return;
      }
      close();
      entry.done(typed);
    } catch (err) {
      close();
      entry.fail(err);
    }
  }

  return (
    <Modal
      size="sm"
      title={
        <span className="flex items-center gap-2">
          {o.destructive && <AlertTriangle className="h-5 w-5 text-danger" aria-hidden />}
          {o.title}
        </span>
      }
      label={o.title}
      onClose={cancel}
    >
      <form onSubmit={submit} data-app-dialog={entry.kind} className="space-y-4">
        {o.message && <div className="text-sm text-muted">{o.message}</div>}
        {entry.kind === "prompt" && (
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">{entry.o.label}</span>
            <input
              ref={input}
              name="value"
              type={entry.o.type ?? "text"}
              autoFocus
              required
              disabled={busy}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${id}-error` : entry.o.hint ? `${id}-hint` : undefined}
              autoComplete={entry.o.autoComplete ?? (entry.o.type === "password" ? "current-password" : "off")}
              className={inputClass}
            />
            {error ? (
              <span id={`${id}-error`} role="alert" className="block text-xs font-medium text-danger">
                {error}
              </span>
            ) : (
              entry.o.hint && (
                <span id={`${id}-hint`} className="block text-xs text-muted">
                  {entry.o.hint}
                </span>
              )
            )}
          </label>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={cancel} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant={o.destructive ? "danger" : "primary"} autoFocus={entry.kind === "confirm"} loading={busy}>
            {o.confirmLabel ?? "OK"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
