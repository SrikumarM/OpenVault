"use client";

import { deriveLoginAuthKey, type LoginKeys } from "@pm/crypto";
import { useCallback, useMemo, type ReactNode } from "react";
import { useDialogs } from "@/components/dialogs";
import { api, ApiError } from "./api";

/** The login key for this account password, as the server checks it. */
export async function authKeyFor(password: string): Promise<string> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  return deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams);
}

/** Re-enter the account password: sensitive actions are allowed for five minutes after. */
export async function stepUp(password: string): Promise<void> {
  await api("POST", "/auth/step-up", { authKey: await authKeyFor(password) });
}

/** Seconds the confirmed password still counts for (0 when it does not). */
export async function stepUpLeft(): Promise<number> {
  const r = await api<{ validUntil: string | null }>("GET", "/auth/step-up");
  return r.validUntil ? Math.max(0, (new Date(r.validUntil).getTime() - Date.now()) / 1000) : 0;
}

/** What `run` gives back when the person cancelled the dialog: nothing happened. */
export const CANCELLED: unique symbol = Symbol("cancelled");
export type Cancelled = typeof CANCELLED;

export interface Ask {
  title?: string;
  message?: ReactNode;
  confirmLabel?: string;
  destructive?: boolean;
}

const PASSWORD_TEXT = "Enter your account password to continue. You won't be asked again for 5 minutes.";
const isStepUp = (e: unknown) => e instanceof ApiError && e.code === "STEP_UP_REQUIRED";
// Several actions that need the password at once share one dialog.
let pending: Promise<boolean> | null = null;

/**
 * The account password, asked in a popup only when it is needed: the server keeps a confirmation for five minutes, and
 * answers STEP_UP_REQUIRED when an action needs a fresh one.
 *
 * - `run(action)` tries the action; if the server wants the password, it asks, confirms and tries once more. The action
 *   must be safe to run twice: prepare keys and decrypt before it, not inside it.
 * - `run(action, { confirm: true })` is for what cannot be undone: it always asks "are you sure?", and when the password
 *   is due that same dialog takes it.
 * - `ensure()` asks ahead of a flow whose last step needs the password (a passkey ceremony, an export).
 * - `ask({ check })` always asks, for when the typed password itself is needed (comparing it with a new passphrase).
 *
 * A wrong password keeps the dialog open with the reason. Each returns false or CANCELLED when the person cancelled.
 */
export function useStepUp() {
  const { prompt, confirm } = useDialogs();

  const askPassword = useCallback(
    (o: Ask = {}, check?: (password: string) => string | null): Promise<boolean> => {
      const shared = !check && !o.title && !o.message;
      if (shared && pending) return pending;
      const asked = prompt({
        title: o.title ?? "Confirm it's you",
        message: o.message ?? PASSWORD_TEXT,
        label: "Your account password",
        type: "password",
        confirmLabel: o.confirmLabel ?? "Continue",
        destructive: o.destructive,
        onSubmit: async (password) => {
          const problem = check?.(password);
          if (problem) return problem;
          try {
            await stepUp(password);
            return null;
          } catch (e) {
            if (e instanceof ApiError && e.code === "INVALID_CREDENTIALS") return "That is not your account password.";
            if (e instanceof ApiError && e.status === 429) return "Too many tries. Wait a few minutes, then try again.";
            throw e;
          }
        },
      }).then((v) => v !== null);
      if (shared) {
        pending = asked;
        void asked.finally(() => {
          if (pending === asked) pending = null;
        });
      }
      return asked;
    },
    [prompt],
  );

  const run = useCallback(
    async <T,>(action: () => Promise<T>, o: Ask & { confirm?: boolean } = {}): Promise<T | Cancelled> => {
      if (o.confirm) {
        const left = await stepUpLeft().catch(() => 0);
        const sure =
          left > 20
            ? await confirm({ title: o.title ?? "Are you sure?", message: o.message, confirmLabel: o.confirmLabel, destructive: o.destructive })
            : await askPassword({
                ...o,
                title: o.title ?? "Confirm it's you",
                message: (
                  <>
                    {o.message && <span className="mb-2 block">{o.message}</span>}
                    <span className="block">Enter your account password to confirm.</span>
                  </>
                ),
              });
        if (!sure) return CANCELLED;
      }
      try {
        return await action();
      } catch (e) {
        if (!isStepUp(e)) throw e;
        if (!(await askPassword())) return CANCELLED;
        return action();
      }
    },
    [askPassword, confirm],
  );

  const ensure = useCallback(
    async (o: Ask & { minSeconds?: number } = {}): Promise<boolean> => {
      const left = await stepUpLeft().catch(() => 0);
      if (left >= (o.minSeconds ?? 90)) return true;
      return askPassword(o.title || o.message ? o : {});
    },
    [askPassword],
  );

  const ask = useCallback((o: Ask & { check?: (password: string) => string | null } = {}) => askPassword(o, o.check ?? (() => null)), [askPassword]);

  return useMemo(() => ({ run, ensure, ask }), [run, ensure, ask]);
}
