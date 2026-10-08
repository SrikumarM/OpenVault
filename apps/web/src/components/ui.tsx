import { clsx } from "clsx";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from "react";

export function Button({
  variant = "primary",
  className,
  ...p
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "danger" }) {
  return (
    <button
      {...p}
      className={clsx(
        "inline-flex items-center justify-center rounded-md px-3 py-2 text-sm font-medium disabled:opacity-50",
        variant === "primary" && "bg-brand text-white hover:opacity-90",
        variant === "ghost" && "border border-line hover:bg-line/40",
        variant === "danger" && "bg-danger text-white hover:opacity-90",
        className,
      )}
    />
  );
}

export function Field({ label, hint, ...p }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string }) {
  return (
    <label className="block space-y-1">
      <span className="text-sm font-medium">{label}</span>
      <input {...p} className="w-full rounded-md border border-line bg-panel px-3 py-2 text-sm" />
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </label>
  );
}

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-line bg-panel p-5 shadow-sm">
      {title && <h2 className="mb-3 text-lg font-semibold">{title}</h2>}
      {children}
    </section>
  );
}

export const ErrorText = ({ error }: { error: string | null }) =>
  error ? (
    <p role="alert" className="text-sm text-danger">
      {error}
    </p>
  ) : null;

export const Centered = ({ children }: { children: ReactNode }) => (
  <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 p-4">{children}</main>
);

/** Clears the clipboard after a delay, but only if it still holds what we copied. */
export async function copySecret(text: string, clearAfterMs = 30_000): Promise<void> {
  await navigator.clipboard.writeText(text);
  setTimeout(async () => {
    try {
      if ((await navigator.clipboard.readText()) === text) await navigator.clipboard.writeText("");
    } catch {
      /* permission denied: nothing more we can do */
    }
  }, clearAfterMs);
}
