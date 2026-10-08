import { describe, expect, it } from "vitest";
import { isRegistrationMethod } from "./index";

describe("isRegistrationMethod", () => {
  it("accepts known methods", () => {
    expect(isRegistrationMethod("invite")).toBe(true);
  });
  it("rejects unknown values", () => {
    expect(isRegistrationMethod("anyone")).toBe(false);
    expect(isRegistrationMethod(undefined)).toBe(false);
  });
});
