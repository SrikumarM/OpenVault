import { describe, expect, it } from "vitest";
import { evaluate, isPermission, PERMISSIONS, riskOf, type Grant, type Scope } from "./index";

const org: Scope = { type: "organization", id: "o1" };
const vault: Scope = { type: "vault", id: "v1" };
const folderParent: Scope = { type: "folder", id: "f-parent" };
const folder: Scope = { type: "folder", id: "f1" };
const item: Scope = { type: "item", id: "i1" };
const field: Scope = { type: "field", id: "i1:password" };
const chain = [field, item, folder, folderParent, vault, org];

const allow = (permission: string, scope: Scope, extra: Partial<Grant> = {}): Grant => ({ permission, effect: "ALLOW", scope, ...extra });
const deny = (permission: string, scope: Scope, extra: Partial<Grant> = {}): Grant => ({ permission, effect: "DENY", scope, ...extra });
const run = (permission: string, grants: Grant[], extra = {}) => evaluate({ permission, chain, grants, ...extra });

describe("registry", () => {
  it("knows risk levels and rejects unknown permissions", () => {
    expect(riskOf("item.reveal")).toBe("H");
    expect(riskOf("role.assign")).toBe("C");
    expect(riskOf("vault.read")).toBe("L");
    expect(isPermission("password.reveal")).toBe(false); // no separate password.* permissions
    expect(run("made.up", [allow("made.up", vault)]).decision).toBe("DENIED");
    expect(PERMISSIONS.size).toBeGreaterThan(80);
  });
});

describe("decision order", () => {
  it("denies by default", () => {
    expect(run("item.read", []).reason).toBe("no grant");
  });
  it("allows with a grant at the exact scope", () => {
    expect(run("item.read", [allow("item.read", item)]).decision).toBe("ALLOWED");
  });
  it("inherits a higher-scope grant downward (vault -> item -> field)", () => {
    expect(run("item.read", [allow("item.read", vault)]).decision).toBe("ALLOWED");
    expect(run("item.read", [allow("item.read", org)]).decision).toBe("ALLOWED");
  });
  it("does not apply grants from scopes outside the chain", () => {
    expect(run("item.read", [allow("item.read", { type: "vault", id: "other" })]).decision).toBe("DENIED");
    expect(run("item.read", [allow("item.read", { type: "item", id: "i2" })]).decision).toBe("DENIED");
  });
  it("does not let a grant for one permission satisfy another (viewer cannot edit, editor cannot reveal)", () => {
    const viewer = [allow("item.read", vault)];
    expect(run("item.update", viewer).decision).toBe("DENIED");
    const editor = [allow("item.read", vault), allow("item.update", vault)];
    expect(run("item.update", editor).decision).toBe("ALLOWED");
    expect(run("item.reveal", editor).decision).toBe("DENIED");
  });
  it("explicit deny beats allow at any scope, regardless of order", () => {
    for (const denyScope of [field, item, folder, vault, org]) {
      const grants = [allow("item.reveal", org), deny("item.reveal", denyScope)];
      expect(run("item.reveal", grants).reason).toBe("explicit deny");
      expect(run("item.reveal", [...grants].reverse()).decision).toBe("DENIED");
    }
  });
  it("a folder-level deny blocks an item-level allow", () => {
    expect(run("item.read", [allow("item.read", item), deny("item.read", folder)]).decision).toBe("DENIED");
  });
  it("a deny in an unrelated scope does not matter", () => {
    const grants = [allow("item.read", vault), deny("item.read", { type: "item", id: "other" })];
    expect(run("item.read", grants).decision).toBe("ALLOWED");
  });
});

describe("time windows", () => {
  const now = new Date("2026-01-10T12:00:00Z");
  it("ignores expired and not-yet-valid grants", () => {
    expect(run("item.read", [allow("item.read", vault, { expiresAt: new Date("2026-01-10T11:59:59Z") })], { now }).decision).toBe("DENIED");
    expect(run("item.read", [allow("item.read", vault, { expiresAt: now })], { now }).decision).toBe("DENIED");
    expect(run("item.read", [allow("item.read", vault, { validFrom: new Date("2026-01-11T00:00:00Z") })], { now }).decision).toBe("DENIED");
  });
  it("honours temporary grants inside their window", () => {
    const g = allow("item.read", vault, { validFrom: new Date("2026-01-10T00:00:00Z"), expiresAt: new Date("2026-01-11T00:00:00Z") });
    expect(run("item.read", [g], { now }).decision).toBe("ALLOWED");
  });
  it("an expired deny no longer blocks", () => {
    const grants = [allow("item.read", vault), deny("item.read", item, { expiresAt: new Date("2026-01-01T00:00:00Z") })];
    expect(run("item.read", grants, { now }).decision).toBe("ALLOWED");
  });
});

describe("policies only restrict", () => {
  const grants = [allow("item.reveal", vault), allow("export.plaintext", org), allow("sharing.create", vault)];
  it("cannot grant on their own", () => {
    expect(run("item.reveal", [], { policies: { requireMfa: false } }).decision).toBe("DENIED");
  });
  it("require MFA", () => {
    expect(run("item.reveal", grants, { policies: { requireMfa: true }, actor: { mfaVerified: false } }).decision).toBe("DENIED");
    expect(run("item.reveal", grants, { policies: { requireMfa: true }, actor: { mfaVerified: true } }).decision).toBe("ALLOWED");
  });
  it("disable plaintext export even for allowed users", () => {
    expect(run("export.plaintext", grants, { policies: { disablePlaintextExport: true } }).reason).toMatch(/plaintext/);
  });
  it("block external sharing", () => {
    expect(run("sharing.create", grants, { policies: { disableExternalSharing: true }, external: true }).decision).toBe("DENIED");
    expect(run("sharing.create", grants, { policies: { disableExternalSharing: true }, external: false }).decision).toBe("ALLOWED");
  });
  it("ask for step-up when authentication is stale, allow when fresh", () => {
    const now = new Date("2026-01-10T12:00:00Z");
    const policies = { stepUpPermissions: ["item.reveal"], stepUpWindowSeconds: 300 };
    expect(run("item.reveal", grants, { policies, now }).decision).toBe("STEP_UP_REQUIRED");
    expect(run("item.reveal", grants, { policies, now, actor: { stepUpAt: new Date("2026-01-10T11:50:00Z") } }).decision).toBe("STEP_UP_REQUIRED");
    expect(run("item.reveal", grants, { policies, now, actor: { stepUpAt: new Date("2026-01-10T11:58:00Z") } }).decision).toBe("ALLOWED");
  });
  it("never asks for step-up when there is no grant (deny first)", () => {
    const policies = { stepUpPermissions: ["item.reveal"] };
    expect(run("item.reveal", [], { policies }).decision).toBe("DENIED");
  });
});

describe("trace", () => {
  it("lists matching grants and contains no secrets", () => {
    const r = run("item.read", [allow("item.read", vault, { id: "g1" }), deny("item.read", item, { id: "g2" })]);
    expect(r.trace.matchedDeny.map((g) => g.id)).toEqual(["g2"]);
    expect(r.trace.matchedAllow.map((g) => g.id)).toEqual(["g1"]);
  });
});
