import type { Metadata } from "next";
import { Atkinson_Hyperlegible_Mono, Atkinson_Hyperlegible_Next } from "next/font/google";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { DialogsProvider } from "@/components/dialogs";
import { IconsProvider } from "@/lib/icons";
import { LibrariesProvider } from "@/lib/libraries";
import { ManifestProvider } from "@/lib/manifest";
import { SessionProvider } from "@/lib/session";
import "./globals.css";

const ui = Atkinson_Hyperlegible_Next({ subsets: ["latin", "latin-ext"], variable: "--font-ui", display: "swap", adjustFontFallback: false });
const code = Atkinson_Hyperlegible_Mono({ subsets: ["latin", "latin-ext"], variable: "--font-code", display: "swap", adjustFontFallback: false });

export const metadata: Metadata = { title: "Password Manager", robots: { index: false } };

export default async function RootLayout({ children }: { children: ReactNode }) {
  await headers(); // opts into dynamic rendering so Next applies the per-request CSP nonce
  return (
    <html lang="en" className={`${ui.variable} ${code.variable}`}>
      <body>
        <SessionProvider>
          <ManifestProvider>
            <LibrariesProvider>
              <IconsProvider>
                <DialogsProvider>{children}</DialogsProvider>
              </IconsProvider>
            </LibrariesProvider>
          </ManifestProvider>
        </SessionProvider>
      </body>
    </html>
  );
}
