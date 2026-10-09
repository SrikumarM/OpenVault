import { Fingerprint, KeyRound, ShieldCheck, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/** The mark: a keyhole in a vault-green block. */
export function BrandMark({ className = "h-10 w-10" }: { className?: string }) {
  return (
    <span className={`grid place-items-center rounded-md bg-brand text-on-brand ${className}`} aria-hidden>
      <svg viewBox="0 0 24 24" className="h-[58%] w-[58%]" fill="currentColor">
        <circle cx="12" cy="9" r="4.2" />
        <path d="M10 12h4l1.4 8.2a.7.7 0 0 1-.7.8H9.3a.7.7 0 0 1-.7-.8z" />
      </svg>
    </span>
  );
}

const POINTS: [LucideIcon, string, string][] = [
  [ShieldCheck, "Encrypted before it leaves your browser", "The server stores ciphertext only. Your vault passphrase never reaches it."],
  [KeyRound, "Share a folder, an item or the whole vault", "Each share has its own key, a level, and an end date if you want one."],
  [Fingerprint, "Two-step sign-in, passkeys, and a Recovery Key", "Unlocking after a break needs your passphrase or passkey, not another code."],
];

/** Pages before sign-in: an ink panel with what the product promises, and the form. */
export function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-screen lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <aside className="relative hidden flex-col justify-between bg-[#17212b] p-12 text-[#e6ecf1] lg:flex" aria-hidden>
        <div className="flex items-center gap-3">
          <BrandMark className="h-9 w-9" />
          <span className="text-lg font-bold tracking-tight">Open Vault</span>
        </div>
        <div className="max-w-md space-y-10">
          <h2 className="text-[2.5rem] font-bold leading-[1.1] tracking-tight">Your team&apos;s passwords, on your own servers, readable only by you.</h2>
          <ul className="space-y-6">
            {POINTS.map(([Icon, title, text]) => (
              <li key={title} className="flex gap-4">
                <Icon className="mt-0.5 h-5 w-5 shrink-0 text-[#3cc39a]" />
                <div>
                  <p className="font-semibold">{title}</p>
                  <p className="text-sm text-[#a9b6c2]">{text}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <div className="space-y-3">
          <div className="h-[3px] w-full overflow-hidden rounded bg-white/10">
            <div className="h-full w-2/3 bg-[#3cc39a]" />
          </div>
          <p className="text-xs text-[#a9b6c2]">Open source and self-hosted, under the Apache 2.0 licence.</p>
        </div>
      </aside>
      <main className="flex items-center justify-center p-5 sm:p-10">
        <div className="w-full max-w-md space-y-5">
          <div className="flex items-center gap-3 lg:hidden">
            <BrandMark />
            <span className="text-lg font-bold tracking-tight">Open Vault</span>
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}
