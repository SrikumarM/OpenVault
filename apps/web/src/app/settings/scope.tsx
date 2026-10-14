"use client";

import { clsx } from "clsx";
import { Building2, MonitorSmartphone } from "lucide-react";
import type { ReactNode } from "react";

/** Who a setting applies to: everyone in the organization, or only you (in this browser). */
export type Scope = "org" | "you";

const SCOPE = {
  org: { label: "Organization", icon: Building2, title: "Applies to everyone in the organization", tone: "bg-info-soft text-info" },
  you: { label: "Just you", icon: MonitorSmartphone, title: "Applies only to you, in this browser", tone: "bg-ok-soft text-ok" },
} as const;

export function ScopeBadge({ scope, className }: { scope: Scope; className?: string }) {
  const s = SCOPE[scope];
  return (
    <span title={s.title} className={clsx("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold", s.tone, className)}>
      <s.icon className="h-3 w-3" aria-hidden />
      {s.label}
      <span className="sr-only">: {s.title.toLowerCase()}</span>
    </span>
  );
}

/** A card with who it applies to just above it. */
export function Scoped({ scope, children }: { scope: Scope; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <ScopeBadge scope={scope} />
      {children}
    </div>
  );
}
