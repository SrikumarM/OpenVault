import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebStream } from "node:stream/web";
import type { GDriveConfig, OneDriveConfig } from "@pm/validation";
import { NeedsAuthError, provider, refresh, type OAuthSecrets, type Provider } from "./oauth";
import type { BackupStorage } from "./storage";

/** Google Drive and OneDrive destinations (ADR-019 §4), through their REST APIs with fetch. */

/** One upload piece: a multiple of both 256 KiB (Google) and 320 KiB (Microsoft). */
export const CHUNK = 10 * 1024 * 1024;
const PIECE_ATTEMPTS = 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const within = (ms: number, signal?: AbortSignal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

async function fileHash(path: string, algorithm: "md5" | "sha256"): Promise<string> {
  const h = createHash(algorithm);
  for await (const piece of createReadStream(path)) h.update(piece as Buffer);
  return h.digest("hex");
}

/** Both APIs answer errors as `{ error: { message } }`. */
async function failure(label: string, res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } | string } | null;
  const message = typeof body?.error === "string" ? body.error : body?.error?.message;
  return new Error(`${label} answered ${res.status}${message ? `: ${message.slice(0, 200)}` : ""}`);
}

/** What the destination needs from the database while it works. */
export interface DriveHooks {
  /** Microsoft replaces the refresh token on every use: the new one must be stored or the next run cannot sign in. */
  saveRefreshToken(token: string): Promise<void>;
  /** The saved sign-in stopped working: the destination shows "Needs sign-in". */
  needsAuth(message: string): Promise<void>;
}

interface Item {
  id: string;
  size: number | string;
}

abstract class DriveStorage implements BackupStorage {
  private token: { value: string; until: number } | null = null;

  constructor(
    protected readonly p: Provider,
    private readonly secrets: OAuthSecrets,
    private readonly hooks: DriveHooks,
  ) {}

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.until) return this.token.value;
    try {
      const t = await refresh(this.p, this.secrets);
      if (t.refresh_token && t.refresh_token !== this.secrets.refreshToken) {
        this.secrets.refreshToken = t.refresh_token;
        await this.hooks.saveRefreshToken(t.refresh_token);
      }
      this.token = { value: t.access_token, until: Date.now() + ((t.expires_in ?? 3600) - 120) * 1000 };
      return t.access_token;
    } catch (e) {
      if (e instanceof NeedsAuthError) await this.hooks.needsAuth(e.message);
      throw e;
    }
  }

  /** An API call with the access token. `timeout: null` for a download, whose body may take hours. */
  protected async api(url: string, init: RequestInit & { allow?: number[]; timeout?: number | null } = {}): Promise<Response> {
    const { allow, timeout = 60_000, ...rest } = init;
    const res = await fetch(url, {
      ...rest,
      headers: { ...(rest.headers as Record<string, string>), Authorization: `Bearer ${await this.accessToken()}` },
      signal: timeout === null ? (rest.signal ?? undefined) : within(timeout, rest.signal ?? undefined),
    });
    if (res.ok || allow?.includes(res.status)) return res;
    throw await failure(this.p.label, res);
  }

  /** Reads an upload answer: the next byte the provider wants, or the finished file. */
  protected abstract progress(res: Response): Promise<number | Item>;
  /** Asks an upload session how much it has, after a piece failed. */
  protected abstract status(session: string, size: number): Promise<Response>;

  /**
   * Sends the file to an upload session in pieces. A failed piece is not simply sent again: the session is asked how
   * much arrived, and the upload goes on from there. The upload URL carries its own authorization.
   */
  protected async upload(session: string, localPath: string, size: number, signal?: AbortSignal): Promise<Item> {
    if (size === 0) throw new Error("The file is empty");
    const fh = await open(localPath, "r");
    try {
      let offset: number | null = 0;
      for (let failures = 0; ; ) {
        try {
          let res: Response;
          if (offset === null) {
            res = await this.status(session, size);
          } else {
            const end = Math.min(offset + CHUNK, size);
            const piece = Buffer.alloc(end - offset);
            await fh.read(piece, 0, piece.length, offset);
            res = await fetch(session, { method: "PUT", headers: { "Content-Range": `bytes ${offset}-${end - 1}/${size}` }, body: piece, signal: within(10 * 60_000, signal) });
          }
          const sent = offset !== null;
          const step = await this.progress(res);
          if (typeof step !== "number") return step;
          offset = step;
          if (sent) failures = 0;
        } catch (e) {
          if (++failures >= PIECE_ATTEMPTS || signal?.aborted) throw e;
          await sleep(1000 * failures * failures);
          offset = null;
        }
      }
    } finally {
      await fh.close();
    }
  }

  abstract put(localPath: string, name: string, signal?: AbortSignal): Promise<{ remoteId: string; size: number }>;
  abstract get(remoteId: string): Promise<Readable>;
  abstract delete(remoteId: string): Promise<{ existed: boolean }>;

  protected body(res: Response): Readable {
    if (!res.body) throw new Error(`${this.p.label} sent no file`);
    return Readable.fromWeb(res.body as unknown as WebStream);
  }

  /** Writes, reads back and deletes a small file. */
  async test(): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "pm-drive-test-"));
    try {
      const body = randomBytes(32);
      await writeFile(join(dir, "t"), body);
      const { remoteId } = await this.put(join(dir, "t"), `.pm-backup-test-${randomBytes(6).toString("hex")}`);
      try {
        const back: Buffer[] = [];
        for await (const piece of await this.get(remoteId)) back.push(piece as Buffer);
        if (!Buffer.concat(back).equals(body)) throw new Error("The test file came back different");
      } finally {
        await this.delete(remoteId);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

const DRIVE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const FOLDER = "application/vnd.google-apps.folder";

export class GoogleDriveStorage extends DriveStorage {
  private folderId: string | null = null;

  constructor(private readonly config: GDriveConfig, secrets: OAuthSecrets, hooks: DriveHooks) {
    super(provider("GDRIVE"), secrets, hooks);
  }

  /** With the drive.file scope the app sees only what it created, so a search by name finds its own folder or none. */
  private async folder(): Promise<string> {
    if (this.folderId) return this.folderId;
    const q = `name = '${this.config.folderName}' and mimeType = '${FOLDER}' and trashed = false`;
    const found = (await (await this.api(`${DRIVE}/files?${new URLSearchParams({ q, fields: "files(id)", pageSize: "1" })}`)).json()) as { files?: { id: string }[] };
    this.folderId =
      found.files?.[0]?.id ??
      ((await (await this.api(`${DRIVE}/files?fields=id`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: this.config.folderName, mimeType: FOLDER }) })).json()) as { id: string }).id;
    return this.folderId;
  }

  protected async progress(res: Response): Promise<number | Item> {
    // 308 without a Location is "resume incomplete": fetch hands it back instead of following it
    if (res.status === 308) {
      const range = res.headers.get("range");
      return range ? Number(range.split("-")[1]) + 1 : 0;
    }
    if (res.ok) return (await res.json()) as Item;
    throw await failure(this.p.label, res);
  }

  protected status(session: string, size: number): Promise<Response> {
    return fetch(session, { method: "PUT", headers: { "Content-Range": `bytes */${size}` }, signal: AbortSignal.timeout(60_000) });
  }

  async put(localPath: string, name: string, signal?: AbortSignal): Promise<{ remoteId: string; size: number }> {
    const { size } = await stat(localPath);
    const start = await this.api(`${DRIVE_UPLOAD}/files?uploadType=resumable&fields=id,size,md5Checksum`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": "application/octet-stream", "X-Upload-Content-Length": String(size) },
      body: JSON.stringify({ name, parents: [await this.folder()] }),
      signal,
    });
    const session = start.headers.get("location");
    if (!session) throw new Error("Google Drive did not start the upload");
    const item = (await this.upload(session, localPath, size, signal)) as Item & { md5Checksum?: string };
    // md5Checksum is asked for in `fields`, so a missing one fails the check too
    const problem =
      Number(item.size) !== size ? `The uploaded file has ${item.size} bytes, expected ${size}` : item.md5Checksum !== (await fileHash(localPath, "md5")) ? "Google Drive holds a different file than was sent (MD5 differs)" : null;
    if (problem) {
      // Drive keeps files of the same name side by side: a retried upload would leave this one behind, unrecorded
      await this.delete(item.id).catch(() => undefined);
      throw new Error(problem);
    }
    return { remoteId: item.id, size };
  }

  async get(remoteId: string): Promise<Readable> {
    return this.body(await this.api(`${DRIVE}/files/${encodeURIComponent(remoteId)}?alt=media`, { timeout: null }));
  }

  async delete(remoteId: string): Promise<{ existed: boolean }> {
    const res = await this.api(`${DRIVE}/files/${encodeURIComponent(remoteId)}`, { method: "DELETE", allow: [404] });
    return { existed: res.status !== 404 };
  }
}

const GRAPH = "https://graph.microsoft.com/v1.0/me/drive";

/** Files go to the app's own folder (Apps/<app name>): the scope Files.ReadWrite.AppFolder reaches nothing else. */
export class OneDriveStorage extends DriveStorage {
  constructor(config: OneDriveConfig, secrets: OAuthSecrets, hooks: DriveHooks) {
    super(provider("ONEDRIVE", config.tenant), secrets, hooks);
  }

  /** 202 after a piece, or 200 from a status query, lists the ranges still missing; the finished file has an id. */
  protected async progress(res: Response): Promise<number | Item> {
    if (!res.ok) throw await failure(this.p.label, res);
    const body = (await res.json()) as Item & { nextExpectedRanges?: string[] };
    if (body.id) return body;
    return Number(body.nextExpectedRanges?.[0]?.split("-")[0] ?? 0);
  }

  protected status(session: string): Promise<Response> {
    return fetch(session, { signal: AbortSignal.timeout(60_000) });
  }

  async put(localPath: string, name: string, signal?: AbortSignal): Promise<{ remoteId: string; size: number }> {
    const { size } = await stat(localPath);
    const start = await this.api(`${GRAPH}/special/approot:/${encodeURIComponent(name)}:/createUploadSession`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "replace" } }),
      signal,
    });
    const { uploadUrl } = (await start.json()) as { uploadUrl?: string };
    if (!uploadUrl) throw new Error("OneDrive did not start the upload");
    const item = (await this.upload(uploadUrl, localPath, size, signal)) as Item & { file?: { hashes?: { sha256Hash?: string } } };
    if (Number(item.size) !== size) throw new Error(`The uploaded file has ${item.size} bytes, expected ${size}`);
    // shortcut: personal OneDrive reports only quickXorHash, so there the size is the only check; add quickXorHash if that matters.
    const sha = item.file?.hashes?.sha256Hash;
    if (sha && sha.toLowerCase() !== (await fileHash(localPath, "sha256"))) throw new Error("OneDrive holds a different file than was sent (SHA-256 differs)");
    return { remoteId: item.id, size };
  }

  /** The content address redirects to a short-lived download link; fetch does not carry the token across to it. */
  async get(remoteId: string): Promise<Readable> {
    return this.body(await this.api(`${GRAPH}/items/${encodeURIComponent(remoteId)}/content`, { timeout: null }));
  }

  async delete(remoteId: string): Promise<{ existed: boolean }> {
    const res = await this.api(`${GRAPH}/items/${encodeURIComponent(remoteId)}`, { method: "DELETE", allow: [404] });
    return { existed: res.status !== 404 };
  }
}
