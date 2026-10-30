import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHUNK, GoogleDriveStorage, OneDriveStorage, type DriveHooks } from "./drives";
import { authorizeUrl, NeedsAuthError, provider, redirectUri } from "./oauth";

/** Google Drive and OneDrive against faked HTTP answers: the requests they make, and what they make of the replies. */

const dir = mkdtempSync(join(tmpdir(), "pm-drive-spec-"));
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** Replaces fetch with `answer`, recording each request. */
function fake(answer: (c: Call, n: number) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  jest.spyOn(global, "fetch").mockImplementation(async (input, init) => {
    const c: Call = { url: String(input), method: init?.method ?? "GET", headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body };
    calls.push(c);
    return answer(c, calls.length);
  });
  return calls;
}

function hooks(): DriveHooks & { saved: string[]; needs: string[] } {
  const saved: string[] = [];
  const needs: string[] = [];
  return { saved, needs, saveRefreshToken: async (t) => void saved.push(t), needsAuth: async (m) => void needs.push(m) };
}

const secrets = () => ({ clientId: "client-id", clientSecret: "client-secret", refreshToken: "refresh-1" });

afterEach(() => jest.restoreAllMocks());

describe("drive sign-in", () => {
  it("asks for the narrow scope with PKCE and comes back through the web port", () => {
    const u = new URL(authorizeUrl(provider("GDRIVE"), "cid", redirectUri("https://pm.example.com/"), "the-state", "verifier"));
    expect(u.origin).toBe("https://accounts.google.com");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: "cid",
      redirect_uri: "https://pm.example.com/api/v1/backups/oauth/callback",
      scope: "https://www.googleapis.com/auth/drive.file",
      state: "the-state",
      code_challenge: createHash("sha256").update("verifier").digest("base64url"),
      code_challenge_method: "S256",
      access_type: "offline",
    });
    expect(provider("ONEDRIVE", "contoso.com").authorize).toBe("https://login.microsoftonline.com/contoso.com/oauth2/v2.0/authorize");
  });

  it("marks the destination for sign-in when the refresh token is refused", async () => {
    fake(() => json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400));
    const h = hooks();
    await expect(new GoogleDriveStorage({ folderName: "Backups" }, secrets(), h).delete("f1")).rejects.toBeInstanceOf(NeedsAuthError);
    expect(h.needs[0]).toMatch(/invalid_grant.*Connect/);
  });
});

describe("Google Drive", () => {
  it("uploads in pieces, asks where to go on after a failed piece, and checks the MD5", async () => {
    const file = randomBytes(CHUNK + 1000);
    writeFileSync(join(dir, "big"), file);
    const md5 = createHash("md5").update(file).digest("hex");
    let failed = false;
    const calls = fake((c) => {
      if (c.url.includes("oauth2.googleapis.com/token")) return json({ access_token: "at", expires_in: 3600 });
      if (c.url.includes("/drive/v3/files?q=")) return json({ files: [{ id: "folder-1" }] });
      if (c.url.includes("uploadType=resumable")) return new Response(null, { status: 200, headers: { Location: "https://upload.example/session" } });
      const range = c.headers["Content-Range"];
      if (range === `bytes 0-${CHUNK - 1}/${file.length}`) return new Response(null, { status: 308, headers: { Range: `bytes=0-${CHUNK - 1}` } });
      if (range === `bytes ${CHUNK}-${file.length - 1}/${file.length}` && !failed) {
        failed = true;
        throw new TypeError("fetch failed");
      }
      if (range === `bytes */${file.length}`) return new Response(null, { status: 308, headers: { Range: `bytes=0-${CHUNK - 1}` } });
      if (range === `bytes ${CHUNK}-${file.length - 1}/${file.length}`) return json({ id: "file-1", size: String(file.length), md5Checksum: md5 });
      throw new Error(`unexpected ${c.method} ${c.url} ${range}`);
    });
    jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => (fn(), 0)) as unknown as typeof setTimeout);

    const storage = new GoogleDriveStorage({ folderName: "Backups" }, secrets(), hooks());
    expect(await storage.put(join(dir, "big"), "pm-1.dump")).toEqual({ remoteId: "file-1", size: file.length });
    const start = calls.find((c) => c.url.includes("uploadType=resumable"))!;
    expect(JSON.parse(String(start.body))).toEqual({ name: "pm-1.dump", parents: ["folder-1"] });
    expect(start.headers.Authorization).toBe("Bearer at");
    // the session URL carries its own authorization: the access token is not sent to it
    expect(calls.filter((c) => c.url === "https://upload.example/session").every((c) => !c.headers.Authorization)).toBe(true);
    expect(calls.filter((c) => c.url.includes("token"))).toHaveLength(1);
  });

  it("refuses a file that arrived different, and treats a file already gone as deleted", async () => {
    writeFileSync(join(dir, "small"), randomBytes(100));
    fake((c) => {
      if (c.url.includes("token")) return json({ access_token: "at" });
      if (c.url.includes("/drive/v3/files?q=")) return json({ files: [] });
      if (c.url.includes("/drive/v3/files?fields=id")) return json({ id: "new-folder" });
      if (c.url.includes("uploadType=resumable")) return new Response(null, { headers: { Location: "https://upload.example/s" } });
      if (c.url === "https://upload.example/s") return json({ id: "f", size: "100", md5Checksum: "0".repeat(32) });
      return new Response(null, { status: 404 });
    });
    const storage = new GoogleDriveStorage({ folderName: "Backups" }, secrets(), hooks());
    await expect(storage.put(join(dir, "small"), "x.dump")).rejects.toThrow(/MD5/);
    expect(await storage.delete("gone")).toEqual({ existed: false });
  });
});

describe("OneDrive", () => {
  it("keeps the new refresh token, uploads to the app folder and checks the size and SHA-256", async () => {
    const file = randomBytes(5000);
    writeFileSync(join(dir, "od"), file);
    const sha = createHash("sha256").update(file).digest("hex").toUpperCase();
    const calls = fake((c) => {
      if (c.url.includes("login.microsoftonline.com/common/oauth2/v2.0/token")) return json({ access_token: "at", refresh_token: "refresh-2", expires_in: 3600 });
      if (c.url.includes("/special/approot:/pm-1.dump:/createUploadSession")) return json({ uploadUrl: "https://upload.example/od" });
      if (c.url === "https://upload.example/od") return json({ id: "item-1", size: 5000, file: { hashes: { sha256Hash: sha } } }, 201);
      if (c.url.endsWith("/items/item-1") && c.method === "DELETE") return new Response(null, { status: 204 });
      throw new Error(`unexpected ${c.method} ${c.url}`);
    });
    const h = hooks();
    const storage = new OneDriveStorage({ tenant: "common" }, secrets(), h);
    expect(await storage.put(join(dir, "od"), "pm-1.dump")).toEqual({ remoteId: "item-1", size: 5000 });
    expect(await storage.delete("item-1")).toEqual({ existed: true });
    expect(h.saved).toEqual(["refresh-2"]);
    const token = new URLSearchParams(String(calls[0]!.body));
    expect(Object.fromEntries(token)).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-1", scope: "Files.ReadWrite.AppFolder offline_access" });
    expect(calls.find((c) => c.url === "https://upload.example/od")!.headers).toEqual({ "Content-Range": "bytes 0-4999/5000" });
  });

  it("goes on from the range OneDrive expects after a failed piece", async () => {
    const file = randomBytes(CHUNK + 10);
    writeFileSync(join(dir, "od2"), file);
    let fail = true;
    const ranges: string[] = [];
    fake((c) => {
      if (c.url.includes("token")) return json({ access_token: "at" });
      if (c.url.includes("createUploadSession")) return json({ uploadUrl: "https://upload.example/od2" });
      if (c.method === "GET") return json({ nextExpectedRanges: [`${CHUNK}-`] });
      ranges.push(c.headers["Content-Range"]!);
      if (c.headers["Content-Range"]!.startsWith("bytes 0-")) return json({ nextExpectedRanges: [`${CHUNK}-`] }, 202);
      if (fail) {
        fail = false;
        return json({ error: { message: "try later" } }, 503);
      }
      return json({ id: "item-2", size: file.length }, 201);
    });
    jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => (fn(), 0)) as unknown as typeof setTimeout);
    expect(await new OneDriveStorage({ tenant: "common" }, secrets(), hooks()).put(join(dir, "od2"), "pm.dump")).toEqual({ remoteId: "item-2", size: file.length });
    expect(ranges).toEqual([`bytes 0-${CHUNK - 1}/${file.length}`, `bytes ${CHUNK}-${file.length - 1}/${file.length}`, `bytes ${CHUNK}-${file.length - 1}/${file.length}`]);
  });
});
