/** @type {import('next').NextConfig} */
const API_ORIGIN = process.env.API_ORIGIN ?? "http://localhost:4000";

export default {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ["@pm/crypto", "@pm/validation"],
  // The browser tests keep every page compiled for the whole run. The dev server otherwise drops a page unused for a
  // minute and compiles it again on the next visit, which on a busy machine makes a click seem to do nothing.
  ...(process.env.PM_DEV_KEEP_PAGES ? { onDemandEntries: { maxInactiveAge: 60 * 60 * 1000, pagesBufferLength: 100 } } : {}),
  // The browser only talks to its own origin; Next forwards /api to the API. Cookies and the
  // Origin check therefore work without CORS.
  // Next aborts a proxied request after 30 s without a byte from the API (its default). A restore from a backup
  // (POST /setup/restore) answers only when it is done, so allow as long as its lock: 6 hours.
  experimental: { proxyTimeout: 6 * 60 * 60 * 1000 },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_ORIGIN}/api/:path*` }];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};
