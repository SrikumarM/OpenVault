import { NextResponse, type NextRequest } from "next/server";

/**
 * Per-request CSP nonce. Scripts run only if they carry the nonce, so injected markup cannot
 * execute. 'wasm-unsafe-eval' is required for the Argon2id WebAssembly build (not for JS eval).
 */
export function middleware(request: NextRequest) {
  // 127.0.0.1 and [::1] are this machine, but to the browser a different site than localhost: the API would refuse the
  // origin and passkeys do not work on IP addresses. Send them to the same page on localhost. Only browsers opening a
  // page need this; health probes and scripts calling 127.0.0.1 (inside the container, too) get their answer as is.
  const host = request.headers.get("host") ?? "";
  const loopback = host.match(/^(?:127\.0\.0\.1|\[::1\])(:\d+)?$/);
  if (loopback && request.headers.get("sec-fetch-mode") === "navigate") {
    const proto = request.headers.get("x-forwarded-proto") ?? "http";
    return NextResponse.redirect(`${proto}://localhost${loopback[1] ?? ""}${request.nextUrl.basePath}${request.nextUrl.pathname}${request.nextUrl.search}`, 308);
  }
  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV !== "production";
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'wasm-unsafe-eval'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${dev ? " ws:" : ""}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: [{ source: "/((?!_next/static|_next/image|favicon.ico).*)", missing: [{ type: "header", key: "next-router-prefetch" }] }],
};
