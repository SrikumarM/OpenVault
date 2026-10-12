import { describe, expect, it } from "vitest";
import { b64u, createUserSchema, firstSignInSchema, kdfParamsSchema, loginRequestSchema, passwordProblem, passwordRules } from "./index";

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
