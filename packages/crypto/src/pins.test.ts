import { describe, expect, it } from "vitest";
import { bytesEqual, decodePayload, encodePayload, fingerprint, fromB64u, generateKeyPair, randomBytes, toB64u } from "./index";
import { openKeyPins, publicKeyFromPrivate, sealKeyPins } from "./pins";

describe("key pins", () => {
  it("works out the same public key as the one generated with the private key", async () => {
    const pair = await generateKeyPair();
    const derived = await publicKeyFromPrivate(pair.privateKey);
    expect(bytesEqual(derived, pair.publicKey)).toBe(true);
    expect(await fingerprint(derived)).toBe(await fingerprint(pair.publicKey));
  });

  it("round-trips under the account key and fails under another or when tampered with", async () => {
    const ak = randomBytes(32);
    const pins = { "user-1": "fp-one", "user-2": "fp-two" };
    const ct = await sealKeyPins(ak, pins);
    expect(await openKeyPins(ak, ct)).toEqual(pins);
    await expect(openKeyPins(randomBytes(32), ct)).rejects.toThrow();
    const p = decodePayload(ct);
    const body = fromB64u(p.ct);
    body[0] = body[0]! ^ 1;
    await expect(openKeyPins(ak, encodePayload({ ...p, ct: toB64u(body) }))).rejects.toThrow("decryption failed");
  });
});
