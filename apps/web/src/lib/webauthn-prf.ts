import { fromB64u } from "@pm/crypto";

/**
 * Thin wrappers around navigator.credentials for the WebAuthn PRF extension.
 * @simplewebauthn/browser passes extension results through untouched (raw ArrayBuffers) and does not convert PRF
 * inputs, so passkey sign-in uses the platform API directly. The PRF output stays in the browser: what is sent to the
 * server is the credential response with its client extension results removed.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const buf = (s: string): ArrayBuffer => {
  const b = fromB64u(s);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
};
const bytesOf = (b: ArrayBuffer): Uint8Array => new Uint8Array(b.slice(0));

/** PRF needs PublicKeyCredential.toJSON, which every browser with PRF support also has. */
export const passkeySignInSupported = (): boolean =>
  typeof window !== "undefined" && typeof PublicKeyCredential !== "undefined" && typeof (PublicKeyCredential.prototype as Json).toJSON === "function";

function toServerJson(cred: PublicKeyCredential): Json {
  const json = (cred as Json).toJSON();
  json.clientExtensionResults = {}; // never send PRF output to the server
  return json;
}

function prfOutput(cred: PublicKeyCredential): { output: Uint8Array | null; enabled: boolean } {
  const prf = (cred.getClientExtensionResults() as Json).prf;
  const first: ArrayBuffer | undefined = prf?.results?.first;
  return { output: first ? bytesOf(first) : null, enabled: !!prf?.enabled || !!first };
}

/** Asks one credential for its PRF output with the given input (a second prompt). */
export async function evaluate(credentialId: string, salt: Uint8Array): Promise<Uint8Array | null> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: "public-key", id: buf(credentialId) }],
      userVerification: "required",
      extensions: { prf: { eval: { first: salt as BufferSource } } } as Json,
    },
  })) as PublicKeyCredential | null;
  return cred ? prfOutput(cred).output : null;
}

/**
 * Registers a passkey and asks the authenticator for its PRF output. Some authenticators only evaluate the PRF on a
 * later sign-in, so when the first answer has no output we ask once more (a second prompt) before giving up.
 * `prf` is null when the authenticator cannot do PRF: the passkey is then usable only as a second factor.
 */
export async function createWithPrf(options: Json, salt: Uint8Array): Promise<{ response: Json; prf: Uint8Array | null }> {
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: buf(options.challenge),
      rp: options.rp,
      user: { id: buf(options.user.id), name: options.user.name, displayName: options.user.displayName ?? options.user.name },
      pubKeyCredParams: options.pubKeyCredParams,
      timeout: options.timeout,
      attestation: options.attestation,
      authenticatorSelection: options.authenticatorSelection,
      excludeCredentials: (options.excludeCredentials ?? []).map((c: Json) => ({ type: "public-key", id: buf(c.id), transports: c.transports })),
      extensions: { prf: { eval: { first: salt as BufferSource } } } as Json,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("cancelled");
  const { output, enabled } = prfOutput(cred);
  const response = toServerJson(cred);
  if (output) return { response, prf: output };
  return { response, prf: enabled ? await evaluate(cred.id, salt).catch(() => null) : null };
}

/**
 * Answers a sign-in challenge and returns the PRF output, for `salt`, of the credential the authenticator picked. The
 * options name no credential (discoverable sign-in), so the input is one `eval` for all (evalByCredential needs a list).
 */
export async function getWithPrf(options: Json, salt: string): Promise<{ response: Json; prf: Uint8Array | null }> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: buf(options.challenge),
      rpId: options.rpId,
      timeout: options.timeout,
      userVerification: "required",
      allowCredentials: (options.allowCredentials ?? []).map((c: Json) => ({ type: "public-key", id: buf(c.id), transports: c.transports })),
      extensions: { prf: { eval: { first: buf(salt) } } } as Json,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("cancelled");
  return { response: toServerJson(cred), prf: prfOutput(cred).output };
}
