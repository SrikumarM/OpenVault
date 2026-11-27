import { openKeyPins, sealKeyPins, type KeyPins } from "@pm/crypto";
import { api } from "./api";

/** Per sign-in: a new unlock brings a new Account Key object, so a fresh cache. */
const cache = new WeakMap<Uint8Array, Promise<KeyPins>>();

async function fetchPins(accountKey: Uint8Array): Promise<KeyPins> {
  const { keyPinsCt } = await api<{ keyPinsCt: string | null }>("GET", "/account/key-pins");
  // Missing or not openable: no pins, so every key is asked about again. Never a reason to trust one.
  return keyPinsCt ? openKeyPins(accountKey, keyPinsCt).catch(() => ({})) : {};
}

/** The fingerprints you checked with colleagues, by user id. */
export function loadPins(accountKey: Uint8Array): Promise<KeyPins> {
  let p = cache.get(accountKey);
  if (!p) {
    p = fetchPins(accountKey);
    cache.set(accountKey, p);
    p.catch(() => cache.delete(accountKey));
  }
  return p;
}

/** Remembers fingerprints you just checked. Merged into what the server has now, so another tab's pins are kept. */
export async function pinKeys(accountKey: Uint8Array, add: KeyPins): Promise<void> {
  const pins = { ...(await fetchPins(accountKey)), ...add };
  await api("PUT", "/account/key-pins", { keyPinsCt: await sealKeyPins(accountKey, pins) });
  cache.set(accountKey, Promise.resolve(pins));
}
