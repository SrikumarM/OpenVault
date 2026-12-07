"use client";

import { DEFAULT_BRANDING, DENSITY_KEY, FONT_KEY, THEME_KEY, type Branding, type ThemeChoice } from "./branding-shared";
import { withBase } from "./base-path";
export { DEFAULT_BRANDING, DENSITY_KEY, FONT_KEY, THEME_BOOT_SCRIPT, THEME_KEY, logoSrc, type Branding, type ThemeChoice } from "./branding-shared";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export function readThemeChoice(): ThemeChoice {
  try {
    const v = window.localStorage.getItem(THEME_KEY);
    return v === "light" || v === "dark" || v === "auto" ? v : "";
  } catch {
    return "";
  }
}

/** Sets the theme on <html>: this person's choice, else the organization's. "auto" leaves it to the device. */
export function applyLook(b: Pick<Branding, "theme">, choice: ThemeChoice = readThemeChoice()): void {
  const root = document.documentElement;
  const theme = choice || b.theme;
  if (theme === "auto") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", theme);
}

export type Density = "comfortable" | "compact";
function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // applied for this page, not remembered
  }
}
/** This person's interface font in this browser ("atkinson" is the default). */
export const readFont = (): string => read(FONT_KEY) ?? "atkinson";
export const readDensity = (): Density => (read(DENSITY_KEY) === "compact" ? "compact" : "comfortable");
export function chooseFont(font: string): void {
  write(FONT_KEY, font === "atkinson" ? null : font);
  if (font === "atkinson") document.documentElement.removeAttribute("data-font");
  else document.documentElement.setAttribute("data-font", font);
}
export function chooseDensity(density: Density): void {
  write(DENSITY_KEY, density === "compact" ? "compact" : null);
  if (density === "compact") document.documentElement.setAttribute("data-density", "compact");
  else document.documentElement.removeAttribute("data-density");
}

/** Fired after a setting is saved, so every open page picks up the new name, look and formats. */
export const BRANDING_CHANGED = "pm:branding-changed";

interface Ctx {
  branding: Branding;
  /** Changes whenever the logo might have, so its picture is fetched again. */
  version: string;
  refresh(): Promise<void>;
}

const BrandingCtx = createContext<Ctx>({ branding: DEFAULT_BRANDING, version: "", refresh: async () => undefined });

export function useBranding(): Branding {
  return useContext(BrandingCtx).branding;
}
export function useBrandingCtx(): Ctx {
  return useContext(BrandingCtx);
}

let current: Branding = DEFAULT_BRANDING;
/** For code outside React (date formatting, the clipboard): the latest settings this page knows. */
export function currentBranding(): Branding {
  return current;
}

export function BrandingProvider({ initial, children }: { initial: Branding; children: ReactNode }) {
  const [branding, setBranding] = useState<Branding>(initial);
  const [version, setVersion] = useState(() => String(initial.logo ?? ""));
  current = branding;

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(withBase("/api/v1/settings/public"), { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) return;
      const next = (await res.json()) as Branding;
      setBranding(next);
      setVersion(`${next.logo ?? ""}-${Date.now()}`);
    } catch {
      // keep what we have
    }
  }, []);

  useEffect(() => {
    applyLook(branding);
    document.title = branding.appName;
  }, [branding]);

  useEffect(() => {
    void refresh();
    const changed = () => void refresh();
    window.addEventListener(BRANDING_CHANGED, changed);
    // another tab saved a setting, or this person picked a theme there
    const storage = (e: StorageEvent) => {
      if (e.key === THEME_KEY) applyLook(current);
      if (e.key === FONT_KEY) chooseFont(readFont());
      if (e.key === DENSITY_KEY) chooseDensity(readDensity());
    };
    window.addEventListener("storage", storage);
    return () => {
      window.removeEventListener(BRANDING_CHANGED, changed);
      window.removeEventListener("storage", storage);
    };
  }, [refresh]);

  const value = useMemo(() => ({ branding, version, refresh }), [branding, version, refresh]);
  return <BrandingCtx.Provider value={value}>{children}</BrandingCtx.Provider>;
}
