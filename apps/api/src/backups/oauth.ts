import { createHash } from "node:crypto";
import type { OAuthClientSecrets } from "@pm/validation";

/**
 * Signing in to Google Drive and OneDrive (ADR-019 §4): OAuth 2 authorization code with PKCE, under the organization's
 * own app registration. Only the refresh token is kept, sealed with the destination's other secrets.
 */

export type DriveKind = "GDRIVE" | "ONEDRIVE";

/** What a drive destination keeps sealed. `refreshToken` is there once someone has connected it. */
export type OAuthSecrets = OAuthClientSecrets & { refreshToken?: string };

/** The provider no longer accepts the saved sign-in (revoked, expired, client secret changed): someone must Connect again. */
export class NeedsAuthError extends Error {}

export interface Provider {
  label: string;
  authorize: string;
  token: string;
  scope: string;
  /** Microsoft wants the scope again in token requests; Google does not list it there. */
  tokenScope?: string;
  /** Extra authorize parameters. Google returns a refresh token only with offline access and a fresh consent. */
  extra: Record<string, string>;
}

export function provider(kind: DriveKind, tenant = "common"): Provider {
  return kind === "GDRIVE"
    ? {
        label: "Google Drive",
        authorize: "https://accounts.google.com/o/oauth2/v2/auth",
        token: "https://oauth2.googleapis.com/token",
        scope: "https://www.googleapis.com/auth/drive.file",
        extra: { access_type: "offline", prompt: "consent" },
      }
    : {
        label: "OneDrive",
        authorize: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
        token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
        scope: "Files.ReadWrite.AppFolder offline_access",
        tokenScope: "Files.ReadWrite.AppFolder offline_access",
        extra: { prompt: "select_account" },
      };
}

/** Where the provider sends the browser back: through the web port, like every other API call. */
export const redirectUri = (webOrigin: string): string => `${webOrigin.replace(/\/+$/, "")}/api/v1/backups/oauth/callback`;

const challenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export function authorizeUrl(p: Provider, clientId: string, redirect: string, state: string, verifier: string): string {
  const u = new URL(p.authorize);
  u.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: "code", scope: p.scope, state, code_challenge: challenge(verifier), code_challenge_method: "S256", ...p.extra }).toString();
  return u.toString();
}

export interface Tokens {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
}

async function tokenRequest(p: Provider, s: OAuthSecrets, form: Record<string, string>): Promise<Tokens> {
  const res = await fetch(p.token, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: s.clientId, client_secret: s.clientSecret, ...(p.tokenScope ? { scope: p.tokenScope } : {}), ...form }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<Tokens> & { error?: string; error_description?: string };
  if (res.ok && typeof body.access_token === "string") return body as Tokens;
  const detail = `${body.error ?? `HTTP ${res.status}`}${body.error_description ? `: ${String(body.error_description).split("\n")[0]}` : ""}`.slice(0, 300);
  // invalid_grant: the refresh token was revoked or expired; invalid_client: the client secret changed or expired
  if (["invalid_grant", "invalid_client", "unauthorized_client"].includes(body.error ?? "")) {
    throw new NeedsAuthError(`${p.label} no longer accepts the saved sign-in (${detail}): use Connect on the destination again`);
  }
  throw new Error(`${p.label} sign-in failed: ${detail}`);
}

/** Trades the code from the callback for tokens. Without a refresh token nothing could run later, so that is an error. */
export async function exchange(p: Provider, s: OAuthSecrets, code: string, redirect: string, verifier: string): Promise<Tokens & { refresh_token: string }> {
  const t = await tokenRequest(p, s, { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier });
  if (!t.refresh_token) throw new Error(`${p.label} gave no refresh token: remove the app's access in the account settings and connect again`);
  return t as Tokens & { refresh_token: string };
}

/** A new access token. Microsoft also sends a new refresh token, which replaces the stored one. */
export function refresh(p: Provider, s: OAuthSecrets): Promise<Tokens> {
  if (!s.refreshToken) return Promise.reject(new NeedsAuthError(`Not connected to ${p.label} yet: use Connect on the destination`));
  return tokenRequest(p, s, { grant_type: "refresh_token", refresh_token: s.refreshToken });
}
