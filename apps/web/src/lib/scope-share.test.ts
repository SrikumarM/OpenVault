import { fingerprint, generateKeyPair, openScopeKeys, randomBytes, scopeKid, toB64u, type OpenedVault } from "@pm/crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", async (orig) => ({ ...(await orig<typeof import("./api")>()), api: vi.fn() }));
import { api, ApiError } from "./api";
import type { ScopeInfo, VaultData } from "./items";
import { KEY_NOT_VERIFIED, removeFromScope, type KeyCheck, type Recipient } from "./scope-share";

const calls = vi.mocked(api);
const vault = { id: "v1" } as OpenedVault;
const governedReply = { parentKid: "vk:1", items: [], versions: [], attachments: [], folders: [], scopes: [], templates: [], existing: null };
const data = { ring: new Map([["vk:1", randomBytes(32)]]) } as unknown as VaultData;
const member = (userId: string, email: string) => ({ userId, email, level: "read" as const, expiresAt: null });
const scope: ScopeInfo = { id: "s1", scopeType: "ITEM", scopeId: "i1", keyVersion: 1, parentWrap: "x", members: [member("me", "Me@Example.com"), member("bob", "bob@example.com"), member("eve", "eve@example.com")] };

async function setup() {
  const me = await generateKeyPair();
  const bob = await generateKeyPair();
  const bobFound: Recipient = { userId: "bob", email: "bob@example.com", publicKey: toB64u(bob.publicKey), publicKeyFingerprint: "server label" };
  const lookup = vi.fn(async (email: string) => {
    if (email === "bob@example.com") return bobFound;
    throw new ApiError(404, "NOT_FOUND", "Not found");
  });
  return { me, bob, lookup, bobFp: await fingerprint(bob.publicKey) };
}

beforeEach(() => {
  calls.mockReset();
  calls.mockImplementation(async (method: string, path: string) => (method === "GET" && path.includes("/governed") ? governedReply : undefined) as never);
});
const deletes = () => calls.mock.calls.filter(([m]) => m === "DELETE");

describe("removing people from a shared folder or item", () => {
  it("removes nobody when an unchecked key is refused", async () => {
    const { me, lookup } = await setup();
    const verify = vi.fn(async (_: unknown[]) => false);
    const check: KeyCheck = { self: { email: "me@example.com", publicKey: me.publicKey }, pins: {}, verify };
    await expect(removeFromScope(vault, data, scope, "eve", check, lookup)).rejects.toThrow(KEY_NOT_VERIFIED);
    expect(verify).toHaveBeenCalledWith([expect.objectContaining({ userId: "bob", changed: false })]);
    expect(deletes()).toEqual([]);
  });

  it("names a changed key, and stops before any removal when a remaining person cannot be found", async () => {
    const { me, lookup } = await setup();
    const verify = vi.fn(async (_: unknown[]) => false);
    await expect(removeFromScope(vault, data, scope, "eve", { self: { email: "me@example.com", publicKey: me.publicKey }, pins: { bob: "an older fingerprint" }, verify }, lookup)).rejects.toThrow();
    expect(verify.mock.calls[0]![0]).toEqual([expect.objectContaining({ userId: "bob", changed: true })]);
    // eve stays this time, and the server no longer hands out her key
    await expect(removeFromScope(vault, data, scope, "bob", { self: { email: "me@example.com", publicKey: me.publicKey }, pins: {}, verify: async () => true }, lookup)).rejects.toThrow(/eve@example.com can no longer receive shares/);
    expect(deletes()).toEqual([]);
  });

  it("seals your copy to your own key, looks each other person up once, and only then removes", async () => {
    const { me, bob, lookup, bobFp } = await setup();
    const verify = vi.fn(async (_: unknown[]) => false);
    expect(await removeFromScope(vault, data, scope, "eve", { self: { email: "me@example.com", publicKey: me.publicKey }, pins: { bob: bobFp }, verify }, lookup)).toBe("rotated");
    expect(verify).not.toHaveBeenCalled();
    expect(lookup.mock.calls).toEqual([["bob@example.com"]]);
    const order = calls.mock.calls.map(([m, p]) => `${m} ${p.split("?")[0]}`);
    expect(order).toEqual(["GET /vaults/v1/governed", "DELETE /scopes/s1/members/eve", "POST /scopes/s1/rotate"]);
    const body = calls.mock.calls[2]![2] as { envelopes: { userId: string; envelope: string }[] };
    expect(body.envelopes.map((e) => e.userId)).toEqual(["me", "bob"]);
    for (const [who, pair] of [["me", me], ["bob", bob]] as const) {
      const ring = await openScopeKeys(new Map(), [], [{ scopeKeyId: "s1", keyVersion: 2, envelope: body.envelopes.find((e) => e.userId === who)!.envelope }], pair);
      expect(ring.has(scopeKid("s1", 2))).toBe(true);
    }
  });

  it("needs no keys when nobody is left", async () => {
    const { me, lookup } = await setup();
    const only: ScopeInfo = { ...scope, members: [member("eve", "eve@example.com")] };
    expect(await removeFromScope(vault, data, only, "eve", { self: { email: "me@example.com", publicKey: me.publicKey }, pins: {}, verify: async () => false }, lookup)).toBe("ended");
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("removals nobody is asked about", () => {
  it("trust only the fingerprints a rule recorded, and nothing without a rule", async () => {
    const { ruleVerifier } = await import("./share-rules");
    const rule = { recipients: [{ userId: "bob", email: "bob@example.com", fingerprint: "fp-bob", level: "read" as const }] };
    const bob = { userId: "bob", email: "bob@example.com", fingerprint: "fp-bob", changed: false };
    expect(await ruleVerifier(rule)([bob])).toBe(true);
    expect(await ruleVerifier(rule)([{ ...bob, fingerprint: "fp-swapped" }])).toBe(false);
    expect(await ruleVerifier(rule)([bob, { userId: "carol", email: "carol@example.com", fingerprint: "fp-carol", changed: false }])).toBe(false);
    expect(await ruleVerifier(null)([bob])).toBe(false);
  });
});
