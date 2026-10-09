import { Fingerprint, KeyRound, LockKeyhole, ShieldCheck, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export function BrandMark({ className = "h-10 w-10" }: { className?: string }) {
  return (
    <span className={`grid place-items-center rounded-xl bg-brand-gradient text-white shadow-glow ${className}`} aria-hidden>
      <LockKeyhole className="h-1/2 w-1/2" />
    </span>
  );
}

const POINTS: [LucideIcon, string, string][] = [
  [ShieldCheck, "Zero-knowledge by design", "Everything is encrypted in your browser. The server only ever stores ciphertext."],
  [KeyRound, "Built for teams", "Share vaults with fine-grained permissions, audit every action, recover safely."],
  [Fingerprint, "Modern sign-in", "Two-step verification and passkeys, with a Recovery Key as the safety net."],
];

/** Split-screen layout for the pages shown before sign-in: a brand panel on large screens, the form on the right. */
export function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-screen lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
      <aside className="relative hidden overflow-hidden bg-brand-gradient p-12 text-white lg:flex lg:flex-col lg:justify-between" aria-hidden>
        <div className="pointer-events-none absolute -right-24 -top-24 h-96 w-96 animate-float rounded-full bg-white/10 blur-2xl" />
        <div className="pointer-events-none absolute -bottom-32 -left-20 h-[28rem] w-[28rem] animate-float rounded-full bg-cyan-300/20 blur-3xl [animation-delay:-3s]" />
        <div className="relative flex items-center gap-3">
          <span className="grid h-11 w-11 place-items-center rounded-xl bg-white/20 ring-1 ring-white/30 backdrop-blur">
            <LockKeyhole className="h-5 w-5" />
          </span>
          <span className="text-lg font-semibold tracking-tight">Open Vault</span>
        </div>
        <div className="relative max-w-md space-y-8">
          <h2 className="text-4xl font-bold leading-tight tracking-tight">Your team&apos;s secrets, safe on your own servers.</h2>
          <ul className="space-y-5">
            {POINTS.map(([Icon, title, text]) => (
              <li key={title} className="flex gap-4">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-white/15 ring-1 ring-white/25 backdrop-blur">
                  <Icon className="h-5 w-5" />
                </span>
                <div>
                  <p className="font-semibold">{title}</p>
                  <p className="text-sm text-white/80">{text}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <p className="relative text-xs text-white/70">Open source · Self-hosted · Apache-2.0</p>
      </aside>
      <main className="flex items-center justify-center p-5 sm:p-10">
        <div className="w-full max-w-md space-y-5">
          <div className="flex items-center gap-3 lg:hidden">
            <BrandMark />
            <span className="text-lg font-semibold tracking-tight">Open Vault</span>
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}
