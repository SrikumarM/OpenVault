import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { ManifestProvider } from "@/lib/manifest";
import { SessionProvider } from "@/lib/session";
import "./globals.css";

export const metadata: Metadata = { title: "Password Manager", robots: { index: false } };

export default async function RootLayout({ children }: { children: ReactNode }) {
  await headers(); // opts into dynamic rendering so Next applies the per-request CSP nonce
  return (
    <html lang="en">
      <body>
        <SessionProvider>
          <ManifestProvider>{children}</ManifestProvider>
        </SessionProvider>
      </body>
    </html>
  );
}
