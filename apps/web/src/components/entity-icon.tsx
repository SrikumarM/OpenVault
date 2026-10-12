"use client";

import type { VaultColor } from "@pm/crypto";
import { clsx } from "clsx";
import { useState } from "react";
import { iconSrc, parseIconRef, useOrgIcons } from "@/lib/icons";
import { Avatar } from "./ui";

const SIZE = {
  sm: { box: "h-8 w-8 rounded-lg", glyph: "h-4 w-4", img: "h-5 w-5" },
  md: { box: "h-10 w-10 rounded-xl", glyph: "h-5 w-5", img: "h-6 w-6" },
  lg: { box: "h-14 w-14 rounded-xl", glyph: "h-7 w-7", img: "h-9 w-9" },
} as const;

/**
 * A vault's or an item's icon: a built-in one, a picture from the organization's library, or (without one, or when the
 * picture was deleted) the first letter of its name as before. `tint` colours a built-in icon in a vault's colour.
 */
export function EntityIcon({ icon, name, size = "md", tint }: { icon?: string | null; name: string; size?: keyof typeof SIZE; tint?: VaultColor }) {
  const ref = parseIconRef(icon);
  const { icons } = useOrgIcons();
  const [broken, setBroken] = useState(false);
  const s = SIZE[size];
  if (ref?.kind === "lucide")
    return (
      <span aria-hidden className={clsx("grid shrink-0 place-items-center", s.box, !tint && "bg-brand-soft text-brand")} style={tint ? { background: `rgb(var(--tint-${tint}) / 0.14)`, color: `rgb(var(--tint-${tint}))` } : undefined}>
        <ref.Icon className={s.glyph} />
      </span>
    );
  if (ref?.kind === "org" && !broken && icons.some((i) => i.id === ref.id))
    return (
      <span aria-hidden className={clsx("grid shrink-0 place-items-center bg-raised ring-1 ring-line", s.box)}>
        {/* eslint-disable-next-line @next/next/no-img-element -- a small same-origin picture, never resized by Next */}
        <img src={iconSrc(ref.id)} alt="" className={clsx("object-contain", s.img)} onError={() => setBroken(true)} />
      </span>
    );
  return <Avatar name={name} size={size} />;
}
