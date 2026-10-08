import { describe, expect, it } from "vitest";
import { b64u, kdfParamsSchema, loginRequestSchema } from "./index";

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
