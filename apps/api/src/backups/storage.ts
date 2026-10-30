import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, NoSuchKey, NotFound, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import type { S3Config, S3Secrets } from "@pm/validation";

/** Where backup files are kept. One class per kind of destination (ADR-019 §4); Google Drive and OneDrive are in drives.ts. */
export interface BackupStorage {
  /** Uploads a local file and returns the id the destination knows it by. */
  put(localPath: string, name: string, signal?: AbortSignal): Promise<{ remoteId: string; size: number }>;
  get(remoteId: string): Promise<Readable>;
  /** Deleting a file that is already gone is not an error: the answer says so. */
  delete(remoteId: string): Promise<{ existed: boolean }>;
  /** Writes, reads back and deletes a small file. */
  test(): Promise<void>;
}

export class S3Storage implements BackupStorage {
  private readonly client: S3Client;

  constructor(private readonly config: S3Config, secrets: S3Secrets) {
    this.client = new S3Client({
      region: config.region,
      endpoint: config.endpoint || undefined,
      forcePathStyle: config.forcePathStyle ?? !!config.endpoint,
      credentials: { accessKeyId: secrets.accessKeyId, secretAccessKey: secrets.secretAccessKey },
      // Many S3-compatible services reject the newer default checksums; send them only where the API requires them.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      maxAttempts: 3,
      // the SDK waits forever by default: a store that accepts the connection and never answers would hold a run or a request open
      requestHandler: { connectionTimeout: 10_000, requestTimeout: 300_000 },
    });
  }

  private key(name: string): string {
    const prefix = (this.config.prefix ?? "").replace(/^\/+|\/+$/g, "");
    return prefix ? `${prefix}/${name}` : name;
  }

  async put(localPath: string, name: string, signal?: AbortSignal): Promise<{ remoteId: string; size: number }> {
    // a listener added to a signal that already fired never runs: the time limit may have passed while encrypting
    signal?.throwIfAborted();
    const Key = this.key(name);
    const { size } = await stat(localPath);
    const upload = new Upload({
      client: this.client,
      params: { Bucket: this.config.bucket, Key, Body: createReadStream(localPath), ContentType: "application/octet-stream" },
      partSize: 16 * 1024 * 1024,
      queueSize: 2,
    });
    signal?.addEventListener("abort", () => void upload.abort(), { once: true });
    await upload.done();
    const head = await this.client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key }), { abortSignal: signal });
    if (head.ContentLength !== size) throw new Error(`The uploaded file has ${head.ContentLength ?? "no"} bytes, expected ${size}`);
    return { remoteId: Key, size };
  }

  async get(remoteId: string): Promise<Readable> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: remoteId }));
    return res.Body as Readable;
  }

  async delete(remoteId: string): Promise<{ existed: boolean }> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: remoteId }));
    } catch (e) {
      if (e instanceof NotFound || e instanceof NoSuchKey) return { existed: false };
      throw e;
    }
    await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: remoteId }));
    return { existed: true };
  }

  async test(): Promise<void> {
    const Key = this.key(`.pm-backup-test-${randomBytes(6).toString("hex")}`);
    const body = randomBytes(32);
    await this.client.send(new PutObjectCommand({ Bucket: this.config.bucket, Key, Body: body }));
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key }));
      const back = Buffer.from(await res.Body!.transformToByteArray());
      if (!back.equals(body)) throw new Error("The test file came back different");
    } finally {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key }));
    }
  }
}
