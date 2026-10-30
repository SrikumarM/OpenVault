import { describe, expect, it } from "vitest";
import { forwardedFor } from "./server.mjs";

describe("forwardedFor", () => {
  it("starts the list with the connecting address when nobody sent one", () => {
    expect(forwardedFor(undefined, "203.0.113.7")).toBe("203.0.113.7");
  });

  it("keeps what the client sent but puts the real address last, where the API reads it", () => {
    expect(forwardedFor("10.0.0.1, 1.2.3.4", "203.0.113.7")).toBe("10.0.0.1, 1.2.3.4, 203.0.113.7");
  });
});
