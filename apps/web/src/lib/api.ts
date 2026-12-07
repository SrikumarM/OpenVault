/** Thin fetch wrapper. All calls go to the same origin (/api is proxied), so the session cookie and Origin check just work. */

import { withBase } from "./base-path";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

let csrfToken: string | null = null;
let onUnauthenticated: ((reason: string | null) => void) | null = null;
/**
 * Called when the server says there is no session any more, with why when it knows (an administrator signed you out,
 * idle too long, past its time limit, ended from another of your devices…).
 */
export const setUnauthenticatedHandler = (f: ((reason: string | null) => void) | null) => {
  onUnauthenticated = f;
};
export const setCsrf = (t: string | null) => {
  csrfToken = t;
};

export async function api<T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const h: Record<string, string> = { ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  if (csrfToken && method !== "GET") h["x-csrf-token"] = csrfToken;
  const res = await fetch(withBase(`/api/v1${path}`), {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
    cache: "no-store",
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const json = text ? (JSON.parse(text) as unknown) : undefined;
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
    if (err?.code === "UNAUTHENTICATED") onUnauthenticated?.((err.details as { reason?: string } | undefined)?.reason ?? null);
    throw new ApiError(res.status, err?.code ?? "ERROR", err?.message ?? res.statusText, err?.details);
  }
  return json as T;
}

/** Binary upload/download for encrypted attachments (the JSON wrapper above cannot carry raw bytes). */
export async function apiBytes(method: "GET" | "PUT", path: string, body?: Uint8Array): Promise<Uint8Array | undefined> {
  const h: Record<string, string> = {};
  if (body) h["content-type"] = "application/octet-stream";
  if (csrfToken && method !== "GET") h["x-csrf-token"] = csrfToken;
  const res = await fetch(withBase(`/api/v1${path}`), { method, headers: h, body: body as BodyInit | undefined, credentials: "same-origin", cache: "no-store" });
  if (!res.ok) {
    const json = (await res.json().catch(() => undefined)) as { error?: { code?: string; message?: string } } | undefined;
    throw new ApiError(res.status, json?.error?.code ?? "ERROR", json?.error?.message ?? res.statusText);
  }
  return method === "GET" ? new Uint8Array(await res.arrayBuffer()) : undefined;
}
