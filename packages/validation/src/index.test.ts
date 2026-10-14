import { describe, expect, it } from "vitest";
import { b64u, createUserSchema, firstSignInSchema, kdfParamsSchema, loginRequestSchema, passwordProblem, passwordRules, parseIpRange, parseOrigin, settingDef, settingValue, SETTINGS } from "./index";

const key32 = Buffer.alloc(32, 1).toString("base64url");

describe("b64u", () => {
  it("accepts correct length and rejects wrong length or alphabet", () => {
    expect(b64u(32, 32).safeParse(key32).success).toBe(true);
    expect(b64u(32, 32).safeParse(key32.slice(0, 20)).success).toBe(false);
    expect(b64u(32, 32).safeParse(key32 + "+").success).toBe(false);
  });
});

describe("kdfParamsSchema", () => {
  it("rejects weak parameters", () => {
    expect(kdfParamsSchema.safeParse({ alg: "argon2id", m: 1024, t: 1, p: 1 }).success).toBe(false);
  });
  it("accepts the documented defaults", () => {
    expect(kdfParamsSchema.safeParse({ alg: "argon2id", m: 65536, t: 3, p: 1 }).success).toBe(true);
  });
});

describe("loginRequestSchema", () => {
  it("normalizes email and rejects unknown fields", () => {
    const ok = loginRequestSchema.parse({ email: " A@B.com ", authKey: key32 });
    expect(ok.email).toBe("a@b.com");
    expect(loginRequestSchema.safeParse({ email: "a@b.com", authKey: key32, extra: 1 }).success).toBe(false);
  });
});

describe("password rules", () => {
  const broken = (pw: string, email?: string) => passwordRules(pw, email).filter((r) => !r.ok).map((r) => r.key);
  it("asks for length and a mix, or a long passphrase", () => {
    expect(broken("Short1!")).toEqual(["length"]);
    expect(broken("alllowercaseletters")).toEqual(["mix"]);
    expect(broken("Mixed-case 2026")).toEqual([]);
    expect(broken("correct horse battery staple")).toEqual([]); // long enough without a mix
    expect(broken("owner account password 1")).toEqual([]);
  });
  it("refuses the email name and spaces at the edges", () => {
    expect(broken("Alice@Example.com", "alice@example.com")).toEqual(["email"]);
    expect(broken("alicealicealice", "alicealicealice@example.com")).toEqual(["mix", "email"]);
    expect(broken("alice account password 1", "alice@example.com")).toEqual([]); // containing the name is fine
    expect(broken(" Leading-Space-1")).toEqual(["edges"]);
    expect(passwordProblem("fine Password 1")).toBeNull();
    expect(passwordProblem("short")).toMatch(/12 characters/);
  });
});

describe("temporary passwords", () => {
  const key32 = Buffer.alloc(32, 1).toString("base64url");
  const salt = Buffer.alloc(16, 2).toString("base64url");
  const kdfParams = { alg: "argon2id", m: 65536, t: 3, p: 1 } as const;
  it("carry a login key and the must-change choice, never a password", () => {
    expect(createUserSchema.safeParse({ email: "a@b.com" }).success).toBe(true);
    expect(createUserSchema.safeParse({ email: "a@b.com", temporaryPassword: { kdfSalt: salt, kdfParams, authKey: key32, mustChange: true } }).success).toBe(true);
    expect(createUserSchema.safeParse({ email: "a@b.com", temporaryPassword: { kdfSalt: salt, kdfParams, authKey: key32, mustChange: true, password: "x" } }).success).toBe(false);
    expect(createUserSchema.safeParse({ email: "a@b.com", password: "Temp-Password-1" }).success).toBe(false);
  });
  it("first sign-in takes a ticket, new key material and an optional reuse check", () => {
    const material = {
      kdfSalt: salt,
      kdfParams,
      authKey: key32,
      wrappedAccountKey: Buffer.alloc(60, 3).toString("base64url"),
      recoveryEnvelope: Buffer.alloc(60, 4).toString("base64url"),
      recoveryAuthKey: key32,
      publicKey: Buffer.alloc(65, 5).toString("base64url"),
      publicKeyFingerprint: "abcdefghijklmnopqrstuvwx",
      wrappedPrivateKey: Buffer.alloc(120, 6).toString("base64url"),
    };
    const ticket = Buffer.alloc(32, 7).toString("base64url");
    expect(firstSignInSchema.safeParse({ ...material, ticket }).success).toBe(true);
    expect(firstSignInSchema.safeParse({ ...material, ticket, reuseCheck: key32 }).success).toBe(true);
    expect(firstSignInSchema.safeParse({ ...material, ticket: "short" }).success).toBe(false);
  });
});

describe("organization settings (ADR-011)", () => {
  it("reads addresses and networks, and refuses anything else", () => {
    expect(parseIpRange("203.0.113.7")).toEqual({ address: "203.0.113.7", prefix: null, family: 4 });
    expect(parseIpRange("10.0.0.0/8")).toEqual({ address: "10.0.0.0", prefix: 8, family: 4 });
    expect(parseIpRange("2001:db8::/32")).toMatchObject({ prefix: 32, family: 6 });
    for (const bad of ["10.0.0.256", "10.0.0.0/33", "2001:db8::/129", "example.com", "1.2.3", "01.2.3.4", "1.2.3.4/8/1", ""]) expect(parseIpRange(bad)).toBeNull();
  });

  it("reads origins: scheme and host, nothing after", () => {
    expect(parseOrigin("https://tools.example.com")).toBe("https://tools.example.com");
    expect(parseOrigin("http://localhost:3000/")).toBe("http://localhost:3000");
    for (const bad of ["https://tools.example.com/path", "ftp://x.example", "tools.example.com", "https://a@b.example"]) expect(parseOrigin(bad)).toBeNull();
  });

  it("a saved value counts only while it is still valid; otherwise the default", () => {
    const theme = settingDef("ui.theme")!;
    expect(settingValue({ "ui.theme": "dark" }, theme)).toBe("dark");
    expect(settingValue({ "ui.theme": "purple" }, theme)).toBe("auto");
    expect(settingValue({}, settingDef("retention.item_history")!, 25)).toBe(25);
    expect(SETTINGS.every((d) => d.schema.safeParse(d.fallback).success)).toBe(true);
    // nothing about who may reach the app is public
    expect(SETTINGS.filter((d) => "public" in d && d.public).map((d) => d.key)).not.toContain("security.ip_allowlist");
  });

  it("the minimum password length is the organization's", () => {
    expect(passwordProblem("Abcdefgh1234", undefined, 16)).toBe("Use at least 16 characters.");
    expect(passwordRules("Abcdefgh1234!xyz", undefined, 16).every((r) => r.ok)).toBe(true);
  });
});
