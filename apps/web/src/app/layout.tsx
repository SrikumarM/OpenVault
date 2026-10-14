import type { Metadata } from "next";
import {
  Albert_Sans,
  Atkinson_Hyperlegible_Mono,
  Atkinson_Hyperlegible_Next,
  DM_Sans,
  Figtree,
  Geist,
  IBM_Plex_Sans,
  Instrument_Sans,
  Inter,
  Lexend,
  Manrope,
  Montserrat,
  Nunito_Sans,
  Onest,
  Outfit,
  Plus_Jakarta_Sans,
  Poppins,
  Rubik,
  Sora,
  Source_Sans_3,
  Space_Grotesk,
  Urbanist,
  Work_Sans,
} from "next/font/google";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { DialogsProvider } from "@/components/dialogs";
import { BrandingProvider } from "@/lib/branding";
import { logoSrc, THEME_BOOT_SCRIPT } from "@/lib/branding-shared";
import { loadPublicSettings } from "@/lib/public-settings";
import { IconsProvider } from "@/lib/icons";
import { LibrariesProvider } from "@/lib/libraries";
import { ManifestProvider } from "@/lib/manifest";
import { SessionProvider } from "@/lib/session";
import "./globals.css";

const ui = Atkinson_Hyperlegible_Next({ subsets: ["latin", "latin-ext"], variable: "--font-atkinson", display: "swap", adjustFontFallback: false });
const code = Atkinson_Hyperlegible_Mono({ subsets: ["latin", "latin-ext"], variable: "--font-code", display: "swap", adjustFontFallback: false });
// The other interface fonts an organization may choose (Settings → Branding and display). Served from this site like
// the default one; not preloaded, so a browser only downloads the one in use.
const inter = Inter({ subsets: ["latin", "latin-ext"], variable: "--font-inter", display: "swap", preload: false });
const figtree = Figtree({ subsets: ["latin", "latin-ext"], variable: "--font-figtree", display: "swap", preload: false });
const jakarta = Plus_Jakarta_Sans({ subsets: ["latin", "latin-ext"], variable: "--font-plus-jakarta", display: "swap", preload: false });
const manrope = Manrope({ subsets: ["latin", "latin-ext"], variable: "--font-manrope", display: "swap", preload: false });
const dmSans = DM_Sans({ subsets: ["latin", "latin-ext"], variable: "--font-dm-sans", display: "swap", preload: false });
const outfit = Outfit({ subsets: ["latin", "latin-ext"], variable: "--font-outfit", display: "swap", preload: false });
const sora = Sora({ subsets: ["latin", "latin-ext"], variable: "--font-sora", display: "swap", preload: false });
const urbanist = Urbanist({ subsets: ["latin", "latin-ext"], variable: "--font-urbanist", display: "swap", preload: false });
const lexend = Lexend({ subsets: ["latin", "latin-ext"], variable: "--font-lexend", display: "swap", preload: false });
const plex = IBM_Plex_Sans({ subsets: ["latin", "latin-ext"], weight: ["400", "500", "600", "700"], variable: "--font-ibm-plex", display: "swap", preload: false });
const grotesk = Space_Grotesk({ subsets: ["latin", "latin-ext"], variable: "--font-space-grotesk", display: "swap", preload: false });
const geist = Geist({ subsets: ["latin", "latin-ext"], variable: "--font-geist", display: "swap", preload: false });
const poppins = Poppins({ subsets: ["latin", "latin-ext"], weight: ["400", "500", "600", "700"], variable: "--font-poppins", display: "swap", preload: false });
const montserrat = Montserrat({ subsets: ["latin", "latin-ext"], variable: "--font-montserrat", display: "swap", preload: false });
const workSans = Work_Sans({ subsets: ["latin", "latin-ext"], variable: "--font-work-sans", display: "swap", preload: false });
const rubik = Rubik({ subsets: ["latin", "latin-ext"], variable: "--font-rubik", display: "swap", preload: false });
const nunito = Nunito_Sans({ subsets: ["latin", "latin-ext"], variable: "--font-nunito-sans", display: "swap", preload: false });
const sourceSans = Source_Sans_3({ subsets: ["latin", "latin-ext"], variable: "--font-source-sans", display: "swap", preload: false });
const albert = Albert_Sans({ subsets: ["latin", "latin-ext"], variable: "--font-albert-sans", display: "swap", preload: false });
const onest = Onest({ subsets: ["latin", "latin-ext"], variable: "--font-onest", display: "swap", preload: false });
const instrument = Instrument_Sans({ subsets: ["latin", "latin-ext"], variable: "--font-instrument-sans", display: "swap", preload: false });
const FONT_VARS = [inter, figtree, jakarta, manrope, dmSans, outfit, sora, urbanist, lexend, plex, grotesk, geist, poppins, montserrat, workSans, rubik, nunito, sourceSans, albert, onest, instrument]
  .map((f) => f.variable)
  .join(" ");

/** The tab shows the organization's application name, and its logo when it has one. */
export async function generateMetadata(): Promise<Metadata> {
  const b = await loadPublicSettings();
  const logo = logoSrc(b, b.logo ?? "");
  return { title: b.appName, robots: { index: false }, ...(logo ? { icons: { icon: [{ url: logo, type: "image/png" }] } } : {}) };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const nonce = (await headers()).get("x-nonce") ?? undefined; // dynamic rendering, so Next applies the per-request CSP nonce
  const b = await loadPublicSettings();
  return (
    <html
      lang={b.locale.split("-")[0] || "en"}
      className={`${ui.variable} ${code.variable} ${FONT_VARS}`}
      data-theme={b.theme === "auto" ? undefined : b.theme}
      suppressHydrationWarning
    >
      <head>
        {/* each person's own theme, font and density, before the first paint (browsers hide a nonce once read, hence no warning) */}
        <script nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      </head>
      <body>
        <BrandingProvider initial={b}>
          <SessionProvider>
            <ManifestProvider>
              <LibrariesProvider>
                <IconsProvider>
                  <DialogsProvider>{children}</DialogsProvider>
                </IconsProvider>
              </LibrariesProvider>
            </ManifestProvider>
          </SessionProvider>
        </BrandingProvider>
      </body>
    </html>
  );
}
