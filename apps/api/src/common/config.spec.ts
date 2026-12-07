import { appUrl, loadConfig } from "./config";

const base = { NODE_ENV: "test", DATABASE_URL: "postgresql://a:b@localhost/x", REDIS_URL: "redis://localhost", WEB_ORIGIN: "https://example.com", AUDIT_HMAC_KEY: "k".repeat(32) };

describe("BASE_PATH", () => {
  it("is stored as empty or /path whatever slashes it was written with", () => {
    for (const [given, stored] of [[undefined, ""], ["", ""], ["/", ""], ["keepass", "/keepass"], ["/keepass/", "/keepass"], ["/a/b", "/a/b"]] as const) {
      expect(loadConfig({ ...base, ...(given === undefined ? {} : { BASE_PATH: given }) }).BASE_PATH).toBe(stored);
    }
  });

  it("refuses characters that do not belong in a path", () => {
    for (const bad of ["/kee pass", "/a?b", "/a#b", "/a//b", "/%2e"]) expect(() => loadConfig({ ...base, BASE_PATH: bad })).toThrow(/BASE_PATH/);
  });

  it("keeps the sub-path out of WEB_ORIGIN, which origin checks compare as is", () => {
    expect(() => loadConfig({ ...base, WEB_ORIGIN: "https://example.com/keepass" })).toThrow(/WEB_ORIGIN/);
  });

  it("joins the two into the address people open", () => {
    expect(appUrl(loadConfig({ ...base, BASE_PATH: "/keepass" }))).toBe("https://example.com/keepass");
    expect(appUrl(loadConfig(base))).toBe("https://example.com");
  });
});
