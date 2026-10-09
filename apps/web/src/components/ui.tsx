import { clsx } from "clsx";
import { AlertTriangle, CheckCircle2, Info, Loader2, XCircle, type LucideIcon } from "lucide-react";
import { AuthLayout } from "./auth-layout";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from "react";

export const inputClass =
  "w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm text-ink shadow-sm transition placeholder:text-muted/70 hover:border-brand/40 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15 disabled:opacity-60";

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
        "inline-flex select-none items-center justify-center gap-1.5 rounded-lg font-medium transition duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50",
        size === "md" ? "px-3.5 py-2 text-sm" : "px-2.5 py-1.5 text-xs",
        variant === "primary" && "bg-brand-gradient text-white shadow-glow hover:brightness-110 hover:shadow-lift",
        variant === "soft" && "bg-brand-soft text-brand hover:bg-brand/20",
        variant === "ghost" && "border border-line bg-panel text-ink shadow-sm hover:border-brand/40 hover:bg-brand-soft hover:text-brand",
        variant === "danger" && "bg-danger text-white shadow-sm hover:brightness-110",
        className,
      )}
    >
      {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : Icon ? <Icon className={size === "md" ? "h-4 w-4" : "h-3.5 w-3.5"} aria-hidden /> : null}
      {children}
    </button>
  );
}

export function Field({ label, hint, className, ...p }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium text-ink">{label}</span>
      <input {...p} className={clsx(inputClass, className)} />
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </label>
  );
}

export function TextArea({ label, className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium text-ink">{label}</span>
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
    <section className={clsx("animate-fade-up rounded-2xl border border-line bg-panel p-5 shadow-card", className)}>
      {(title || action) && (
        <div className="mb-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {Icon && (
              <span className="grid h-8 w-8 place-items-center rounded-lg bg-brand-soft text-brand">
                <Icon className="h-4 w-4" aria-hidden />
              </span>
            )}
            {title && <h2 className="text-base font-semibold tracking-tight">{title}</h2>}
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
    <p role="alert" className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger animate-pop-in">
      <XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <span>{error}</span>
    </p>
  ) : null;

const tones = {
  info: { box: "border-info/30 bg-info-soft text-info", Icon: Info },
  ok: { box: "border-ok/30 bg-ok-soft text-ok", Icon: CheckCircle2 },
  warn: { box: "border-warn/30 bg-warn-soft text-warn", Icon: AlertTriangle },
} as const;

/** A non-error message. `role="status"` so it is announced politely. */
export function Notice({ tone = "info", children, className }: { tone?: keyof typeof tones; children: ReactNode; className?: string }) {
  const { box, Icon } = tones[tone];
  return (
    <div role="status" className={clsx("flex items-start gap-2 rounded-lg border px-3 py-2 text-sm animate-pop-in", box, className)}>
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
  neutral: "bg-line/60 text-muted",
} as const;

export const Badge = ({ tone = "neutral", children }: { tone?: keyof typeof badgeTones; children: ReactNode }) => (
  <span className={clsx("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium", badgeTones[tone])}>{children}</span>
);

const AVATAR_GRADIENTS = [
  "from-indigo-500 to-violet-500",
  "from-fuchsia-500 to-pink-500",
  "from-cyan-500 to-blue-500",
  "from-emerald-500 to-teal-500",
  "from-amber-500 to-orange-500",
  "from-rose-500 to-red-500",
  "from-sky-500 to-indigo-500",
  "from-lime-500 to-emerald-500",
];

/** A colored letter tile. The color is derived from the name so the same item always looks the same. */
export function Avatar({ name, size = "md" }: { name: string; size?: "sm" | "md" | "lg" }) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = (name.trim()[0] ?? "?").toUpperCase();
  return (
    <span
      aria-hidden
      className={clsx(
        "grid shrink-0 place-items-center rounded-xl bg-gradient-to-br font-semibold text-white shadow-sm",
        AVATAR_GRADIENTS[h % AVATAR_GRADIENTS.length],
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
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function EmptyState({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-line bg-panel/60 px-6 py-12 text-center">
      <span className="grid h-14 w-14 place-items-center rounded-2xl bg-brand-soft-gradient text-brand">
        <Icon className="h-7 w-7" aria-hidden />
      </span>
      <p className="font-semibold">{title}</p>
      {children && <div className="max-w-sm text-sm text-muted">{children}</div>}
    </div>
  );
}

/** Underlined tab strip with a thick active indicator. Tabs are buttons with `role="tab"`. */
export function TabStrip<T extends string>({ label, tabs, value, onChange }: { label: string; tabs: readonly (readonly [T, string, LucideIcon])[]; value: T; onChange: (v: T) => void }) {
  return (
    <div role="tablist" aria-label={label} className="flex flex-wrap gap-1 border-b border-line">
      {tabs.map(([k, text, Icon]) => (
        <button
          key={k}
          type="button"
          role="tab"
          aria-selected={value === k}
          onClick={() => onChange(k)}
          className={clsx(
            "-mb-px inline-flex items-center gap-1.5 border-b-[2.5px] px-3.5 py-2 text-[13px] font-semibold transition",
            value === k ? "border-brand text-ink" : "border-transparent text-muted hover:text-ink",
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
    <div className="flex items-start justify-between gap-3 rounded-2xl border border-line bg-panel p-4 shadow-card">
      <div className="min-w-0">
        <p className="text-xs font-semibold text-muted">{label}</p>
        <p className="mt-1 text-2xl font-bold tabular-nums tracking-tight">{value}</p>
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
