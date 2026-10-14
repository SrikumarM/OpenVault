"use client";

import { Fingerprint, KeyRound, ShieldCheck, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { logoSrc, useBrandingCtx } from "@/lib/branding";
import { parseIconRef } from "@/lib/icons";

/**
 * The organization's logo (Settings → Branding and display): an uploaded picture or one of the icons, otherwise the
 * mark, a keyhole in a vault-green block.
 */
export function BrandMark({ className = "h-10 w-10" }: { className?: string }) {
  const { branding, version } = useBrandingCtx();
  const src = logoSrc(branding, version);
  if (src) return <img src={src} alt="" aria-hidden className={`rounded-xl object-contain ${className}`} />;
  const ref = parseIconRef(branding.logo);
  if (ref?.kind === "lucide")
    return (
      <span className={`grid place-items-center rounded-xl bg-brand text-on-brand ${className}`} aria-hidden>
        <ref.Icon className="h-[58%] w-[58%]" />
      </span>
    );
  return (
    <span className={`grid place-items-center rounded-xl bg-brand text-on-brand ${className}`} aria-hidden>
      <svg viewBox="0 0 24 24" className="h-[58%] w-[58%]" fill="currentColor">
        <circle cx="12" cy="9" r="4.2" />
        <path d="M10 12h4l1.4 8.2a.7.7 0 0 1-.7.8H9.3a.7.7 0 0 1-.7-.8z" />
      </svg>
    </span>
  );
}

/** The organization's application name. */
export function AppName({ className }: { className?: string }) {
  const { branding } = useBrandingCtx();
  return <span className={className}>{branding.appName}</span>;
}

const POINTS: [LucideIcon, string, string][] = [
  [ShieldCheck, "Encrypted before it leaves your browser", "The server stores ciphertext only. Your password never reaches it."],
  [KeyRound, "Share a folder, an item or the whole vault", "Each share has its own key, a level, and an end date if you want one."],
  [Fingerprint, "Two-step sign-in, passkeys, and a Recovery Key", "A code from your phone at every sign-in; unlocking after a break needs only your password or a passkey."],
];

/** Pages before sign-in: an ink panel with what the product promises, and the form. */
export function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-screen lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <aside className="relative m-3 hidden flex-col justify-between overflow-hidden rounded-3xl bg-rail p-12 text-rail-ink shadow-rail lg:flex" aria-hidden>
        <div className="flex items-center gap-3">
          <BrandMark className="h-9 w-9" />
          <AppName className="text-lg font-extrabold tracking-tight" />
        </div>
        <div className="max-w-md space-y-10">
          <h2 className="text-[2.75rem] font-extrabold leading-[1.06]">Your team&apos;s passwords, on your own servers, readable only by you.</h2>
          <ul className="space-y-6">
            {POINTS.map(([Icon, title, text]) => (
              <li key={title} className="flex gap-4">
                <Icon className="mt-0.5 h-5 w-5 shrink-0 text-[#3cc39a]" />
                <div>
                  <p className="font-semibold">{title}</p>
                  <p className="text-sm text-rail-muted">{text}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <div aria-hidden />
      </aside>
      <main className="flex items-center justify-center p-5 sm:p-10">
        <div className="w-full max-w-md space-y-5">
          <div className="flex items-center gap-3 lg:hidden">
            <BrandMark />
            <AppName className="text-lg font-bold tracking-tight" />
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}
