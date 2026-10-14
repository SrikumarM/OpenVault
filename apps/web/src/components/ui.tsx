import { clsx } from "clsx";
import { AlertTriangle, CheckCircle2, Info, Loader2, XCircle, type LucideIcon } from "lucide-react";
import { AuthLayout } from "./auth-layout";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from "react";
import { currentBranding } from "@/lib/branding";

/**
 * Filled fields: a soft well that turns into a white field with a green ring when focused. No boxed borders at rest,
 * which is what makes long forms read as a calm sheet instead of a grid of boxes.
 */
export const inputClass =
  "w-full rounded-xl border border-transparent bg-raised px-3.5 py-[9px] text-sm text-ink transition placeholder:text-muted/70 hover:bg-line/50 focus:border-brand/50 focus:bg-panel focus:outline-none focus:ring-4 focus:ring-brand/15 disabled:opacity-60";

type Variant = "primary" | "ghost" | "danger" | "soft";
type Size = "sm" | "md";

export function Button({
  variant = "primary",
  size = "md",
  loading,
  icon: Icon,
  className,
  children,
  disabled,
  ...p
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size; loading?: boolean; icon?: LucideIcon }) {
  return (
    <button
      {...p}
      disabled={disabled || loading}
      className={clsx(
        "inline-flex shrink-0 select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-xl font-semibold transition duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50",
        size === "md" ? "h-10 px-4 text-sm" : "h-8 px-3 text-xs",
        variant === "primary" && "bg-brand text-on-brand shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_1px_2px_rgb(var(--shadow)/0.12)] hover:bg-brand-2",
        variant === "soft" && "bg-brand-soft text-brand hover:bg-brand/15",
        variant === "ghost" && "bg-panel text-ink ring-1 ring-line hover:bg-raised hover:ring-ink/15",
        variant === "danger" && "bg-danger text-white hover:brightness-110",
        className,
      )}
    >
      {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : Icon ? <Icon className={size === "md" ? "h-4 w-4" : "h-3.5 w-3.5"} aria-hidden /> : null}
      {children}
    </button>
  );
}

/**
 * A square button with only an icon, the same height as an input and a md Button, so a row of field and buttons lines
 * up. `label` is its accessible name.
 */
export function IconButton({ label, icon: Icon, active, className, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; icon: LucideIcon; active?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      {...p}
      className={clsx(
        "grid h-10 w-10 shrink-0 place-items-center rounded-xl ring-1 transition disabled:pointer-events-none disabled:opacity-50",
        active ? "bg-brand-soft text-brand ring-brand/40" : "bg-panel text-muted ring-line hover:bg-brand-soft hover:text-brand",
        className,
      )}
    >
      <Icon className="h-4 w-4" aria-hidden />
    </button>
  );
}

/**
 * A field with buttons beside it: the label on top, the input and its buttons on one centred row, the hint below the
 * row (so a hint never pushes the buttons out of line with the input). The input inside should use `id` and
 * `aria-describedby={hintId(id)}` when there is a hint.
 */
export const hintId = (id: string) => `${id}-hint`;
export function FieldRow({ id, label, hint, children }: { id: string; label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-[13px] font-semibold text-ink">
        {label}
      </label>
      <div className="flex items-center gap-2">{children}</div>
      {hint && (
        <p id={hintId(id)} className="text-xs text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

export function Field({ label, hint, className, ...p }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-[13px] font-semibold text-ink">{label}</span>
      <input {...p} className={clsx(inputClass, className)} />
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </label>
  );
}

export function TextArea({ label, className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-[13px] font-semibold text-ink">{label}</span>
      <textarea {...p} className={clsx(inputClass, className)} />
    </label>
  );
}

export function Card({
  title,
  icon: Icon,
  action,
  children,
  className,
}: {
  title?: string;
  icon?: LucideIcon;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={clsx("surface p-5 sm:p-6", className)}>
      {(title || action) && (
        <div className="mb-5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {Icon && (
              <span className="grid h-9 w-9 place-items-center rounded-xl bg-brand-soft text-brand">
                <Icon className="h-[18px] w-[18px]" aria-hidden />
              </span>
            )}
            {title && <h2 className="text-[17px] font-bold">{title}</h2>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export const ErrorText = ({ error }: { error: string | null }) =>
  error ? (
    <p role="alert" className="flex items-start gap-2 rounded-xl bg-danger-soft px-3.5 py-2.5 text-sm text-danger animate-pop-in">
      <XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <span>{error}</span>
    </p>
  ) : null;

const tones = {
  info: { box: "bg-info-soft text-info", Icon: Info },
  ok: { box: "bg-ok-soft text-ok", Icon: CheckCircle2 },
  warn: { box: "bg-warn-soft text-warn", Icon: AlertTriangle },
} as const;

/** A non-error message. `role="status"` so it is announced politely. */
export function Notice({ tone = "info", children, className }: { tone?: keyof typeof tones; children: ReactNode; className?: string }) {
  const { box, Icon } = tones[tone];
  return (
    <div role="status" className={clsx("flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-sm animate-pop-in", box, className)}>
      <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1 text-ink">{children}</div>
    </div>
  );
}

const badgeTones = {
  brand: "bg-brand-soft text-brand",
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  danger: "bg-danger-soft text-danger",
  info: "bg-info-soft text-info",
  neutral: "bg-raised text-muted ring-1 ring-line",
} as const;

export const Badge = ({ tone = "neutral", children }: { tone?: keyof typeof badgeTones; children: ReactNode }) => (
  <span className={clsx("inline-flex max-w-full items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11.5px] font-semibold", badgeTones[tone])}>{children}</span>
);

// Quiet, distinguishable tints (not a rainbow): the letter carries the identity, the tone only separates neighbours.
const AVATAR_TONES = ["bg-brand-soft text-brand", "bg-info-soft text-info", "bg-warn-soft text-warn", "bg-raised text-ink ring-1 ring-line", "bg-ok-soft text-ok", "bg-danger-soft text-danger"];

/** A colored letter tile. The color is derived from the name so the same item always looks the same. */
export function Avatar({ name, size = "md" }: { name: string; size?: "sm" | "md" | "lg" }) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = (name.trim()[0] ?? "?").toUpperCase();
  return (
    <span
      aria-hidden
      className={clsx(
        "grid shrink-0 place-items-center rounded-xl font-bold",
        AVATAR_TONES[h % AVATAR_TONES.length],
        size === "sm" && "h-8 w-8 text-sm",
        size === "md" && "h-10 w-10 text-base",
        size === "lg" && "h-14 w-14 text-xl",
      )}
    >
      {letter}
    </span>
  );
}

export const Spinner = ({ className }: { className?: string }) => <Loader2 className={clsx("animate-spin text-brand", className ?? "h-5 w-5")} aria-label="Loading" />;

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4 pb-1">
      <div className="min-w-0 flex-1 basis-[22rem]">
        <h1 className="text-[28px] font-extrabold leading-tight">{title}</h1>
        {subtitle && <p className="mt-1 max-w-2xl text-sm text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function EmptyState({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-2xl bg-raised/60 px-6 py-12 text-center">
      <span className="mb-1 grid h-12 w-12 place-items-center rounded-2xl bg-panel text-brand shadow-card ring-1 ring-line/70">
        <Icon className="h-5 w-5" aria-hidden />
      </span>
      <p className="font-semibold">{title}</p>
      {children && <div className="max-w-sm text-sm text-muted">{children}</div>}
    </div>
  );
}

/** A segmented control: the chosen tab is a raised chip on a soft track. Tabs are buttons with `role="tab"`. */
export function TabStrip<T extends string>({ label, tabs, value, onChange }: { label: string; tabs: readonly (readonly [T, string, LucideIcon])[]; value: T; onChange: (v: T) => void }) {
  return (
    <div role="tablist" aria-label={label} className="inline-flex max-w-full flex-wrap gap-1 rounded-xl bg-raised p-1 ring-1 ring-line/70">
      {tabs.map(([k, text, Icon]) => (
        <button
          key={k}
          type="button"
          role="tab"
          aria-selected={value === k}
          onClick={() => onChange(k)}
          className={clsx(
            "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-semibold transition",
            value === k ? "bg-panel text-ink shadow-card ring-1 ring-line/70" : "text-muted hover:text-ink",
          )}
        >
          <Icon className="h-4 w-4" aria-hidden /> {text}
        </button>
      ))}
    </div>
  );
}

/** A figure with a tinted icon tile, for overview screens. */
export function StatCard({ label, value, detail, icon: Icon, tone = "brand" }: { label: string; value: ReactNode; detail?: string; icon: LucideIcon; tone?: keyof typeof badgeTones }) {
  return (
    <div className="surface flex items-start justify-between gap-3 p-5">
      <div className="min-w-0">
        <p className="text-[13px] font-semibold text-muted">{label}</p>
        <p className="mt-1.5 text-[30px] font-extrabold leading-none tabular-nums tracking-tight">{value}</p>
        {detail && <p className="mt-0.5 text-xs text-muted">{detail}</p>}
      </div>
      <span className={clsx("grid h-10 w-10 shrink-0 place-items-center rounded-xl", badgeTones[tone])}>
        <Icon className="h-5 w-5" aria-hidden />
      </span>
    </div>
  );
}

/** Page frame for the screens shown before sign-in. */
export const Centered = ({ children }: { children: ReactNode }) => <AuthLayout>{children}</AuthLayout>;

/**
 * Copies a secret and clears the clipboard after the organization's delay (Settings → Organization; 0 = never), but
 * only if it still holds what we copied.
 */
export async function copySecret(text: string, clearAfterMs = currentBranding().clipboardSeconds * 1000): Promise<void> {
  await navigator.clipboard.writeText(text);
  if (clearAfterMs <= 0) return;
  setTimeout(async () => {
    try {
      if ((await navigator.clipboard.readText()) === text) await navigator.clipboard.writeText("");
    } catch {
      /* permission denied: nothing more we can do */
    }
  }, clearAfterMs);
}

/** "The clipboard is cleared in 30 seconds." or "" when the organization does not clear it. */
export function clipboardNote(): string {
  const s = currentBranding().clipboardSeconds;
  return s > 0 ? `The clipboard is cleared in ${s} seconds.` : "";
}
