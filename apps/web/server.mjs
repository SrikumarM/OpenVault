import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import next from "next";

/**
 * X-Forwarded-For as a reverse proxy writes it: what the proxies before us said, then the address connecting to us.
 * Next's own server passes on whatever the client sent, so a client reaching the web port directly could choose the
 * address the API sees. Appending the real one makes the web container one trusted hop (TRUST_PROXY_HOPS,
 * docs/DEPLOYMENT.md): the API reads the entry it wrote, which the client cannot forge.
 */
export function forwardedFor(existing, remoteAddress) {
  return existing ? `${existing}, ${remoteAddress}` : remoteAddress;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  const hostname = process.env.HOSTNAME ?? "0.0.0.0";
  const app = next({ dev: false, hostname, port });
  const handle = app.getRequestHandler();
  await app.prepare();
  createServer((req, res) => {
    if (!req.socket.remoteAddress) return void res.destroy(); // the connection is already gone
    req.headers["x-forwarded-for"] = forwardedFor(req.headers["x-forwarded-for"], req.socket.remoteAddress);
    handle(req, res);
  }).listen(port, hostname, () => console.log(`Web UI on http://${hostname}:${port}`));
  // The web server keeps no state, so it stops at once when Docker asks (PID 1 ignores signals without a handler).
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
}
