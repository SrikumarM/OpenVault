/** @type {import('next').NextConfig} */
const API_ORIGIN = process.env.API_ORIGIN ?? "http://localhost:4000";

// The sub-path the app is served under (BASE_PATH, e.g. /keepass), "" at the root. Read at build time: the image is
// built for one base path. Written with or without slashes, like the API's BASE_PATH, which must match.
const BASE_PATH = (process.env.BASE_PATH ?? "").trim().replace(/^\/+|\/+$/g, "");
if (!/^([A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*)?$/.test(BASE_PATH)) throw new Error("BASE_PATH: letters, digits, . _ ~ - and / only");
const basePath = BASE_PATH ? `/${BASE_PATH}` : "";

export default {
  reactStrictMode: true,
  // Next puts it in front of pages, links, the router, its assets and the /api rewrite; src/lib/base-path.ts does the rest.
  basePath,
  env: { NEXT_PUBLIC_BASE_PATH: basePath },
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
