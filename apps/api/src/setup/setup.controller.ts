import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, HttpException, Inject, Logger, NotFoundException, type OnApplicationBootstrap, Param, Post, Put, Query, Req } from "@nestjs/common";
import { idSchema, setupRequestSchema, setupRestoreSchema, type SetupRequest, type SetupRestoreRequest, type SetupStatus } from "@pm/validation";
import type { Request } from "express";
import { releaseLock, RESTORE_LOCK, RESTORE_LOCK_SECONDS } from "../backups/backup-scheduler";
import { BackupService, RestoreError } from "../backups/backup.service";
import { AuditService } from "../audit/audit.service";
import { safeEqual } from "../auth/guards";
import { keyColumns } from "../auth/key-material";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { RbacService } from "../rbac/rbac.service";
import { RedisService } from "../common/redis.service";

const b = (s: string): Buffer => Buffer.from(s, "base64url");

const UPLOAD_DIR = join(tmpdir(), "pm-restore-uploads");
const MAX_UPLOAD_BYTES = 50 * 1024 ** 3;
const UPLOAD_MAX_AGE_MS = 24 * 3600_000;
const uploadPath = (id: string) => join(UPLOAD_DIR, `${id}.part`);

@Controller("setup")
export class SetupController implements OnApplicationBootstrap {
  private readonly log = new Logger(SetupController.name);
  /** Setup and restore always need a token: without SETUP_TOKEN, a random one is made at each start and printed below. */
  private readonly generated: boolean;
  private readonly token: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly rbac: RbacService,
    private readonly backups: BackupService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.generated = !config.SETUP_TOKEN;
    this.token = config.SETUP_TOKEN ?? randomBytes(24).toString("base64url");
  }

  /** Prints the generated token once per start, and only while setup is still open. */
  async onApplicationBootstrap(): Promise<void> {
    if (!this.generated) return;
    const s = await this.prisma.instanceSettings.findUnique({ where: { id: 1 }, select: { setupCompleted: true } }).catch(() => null);
    if (s?.setupCompleted) return;
    this.log.warn(`First-run setup (or restore from a backup) needs this setup token: ${this.token} (set SETUP_TOKEN to choose your own)`);
  }

  private async guard(req: Request, bucket = "setup", limit = 10): Promise<void> {
    if (!(await this.redis.allow(`${bucket}:${req.ip}`, limit, 60))) {
      throw new HttpException({ code: "RATE_LIMITED", message: "Too many requests" }, 429);
    }
    const sent = req.headers["x-setup-token"];
    if (typeof sent !== "string" || !safeEqual(sent, this.token)) {
      throw new ForbiddenException({ code: "SETUP_TOKEN_INVALID", message: "Invalid setup token" });
    }
  }

  /** Restoring from the browser exists only before setup: a server that is in use can never be overwritten from here. */
  private async requireFreshServer(): Promise<void> {
    const s = await this.prisma.instanceSettings.findUnique({ where: { id: 1 }, select: { setupCompleted: true } });
    if (s?.setupCompleted) throw new ConflictException({ code: "SETUP_COMPLETED", message: "Setup has already been completed" });
  }

  @Get("status")
  async status(): Promise<SetupStatus> {
    const s = await this.prisma.instanceSettings.findUnique({ where: { id: 1 } });
    return { setupRequired: !s?.setupCompleted };
  }

  /** First-run only: creates the owner account and organization. Works exactly once. */
  @Post()
  async setup(@Body(new ZodPipe(setupRequestSchema)) body: SetupRequest, @Req() req: Request): Promise<{ userId: string }> {
    await this.guard(req);
    if (await this.redis.client.exists(RESTORE_LOCK)) throw new ConflictException({ code: "ALREADY_RUNNING", message: "A restore from a backup is running now" });

    // The server stores slow hashes of the proof keys, never anything that unlocks the vault.
    const columns = await keyColumns(body);

    const userId = await this.prisma.$transaction(async (tx) => {
      // Raw insert: concurrent first requests must not fail on the unique key.
      await tx.$executeRaw`INSERT INTO "InstanceSettings" ("id", "updatedAt") VALUES (1, now()) ON CONFLICT ("id") DO NOTHING`;
      // Atomic claim: only one concurrent request can flip this flag.
      const claimed = await tx.instanceSettings.updateMany({
        where: { id: 1, setupCompleted: false },
        data: { setupCompleted: true, registrationMethods: ["invite"] },
      });
      if (claimed.count !== 1) {
        throw new ConflictException({ code: "SETUP_COMPLETED", message: "Setup has already been completed" });
      }
      const user = await tx.user.create({
        data: {
          email: body.email,
          status: "ACTIVE",
          ...columns,
        },
      });
      const org = await tx.organization.create({ data: { nameCt: b(body.orgNameCt) } });
      await tx.membership.create({ data: { orgId: org.id, userId: user.id, isOwner: true } });
      await this.rbac.ensureOrgRoles(org.id, tx);
      await this.audit.append(
        { actorId: user.id, action: "setup.completed", resource: `org:${org.id}`, outcome: "success", ip: req.ip },
        tx,
      );
      return user.id;
    }, { maxWait: 10_000, timeout: 15_000 });
    return { userId };
  }

  // ---- Restore from a backup instead of creating an organization (ADR-019 §7 A) ----

  /** Starts an upload. The file arrives in pieces of up to 5 MiB, so any size fits through the web port. */
  @Post("restore/uploads")
  @HttpCode(201)
  async startUpload(@Req() req: Request): Promise<{ uploadId: string }> {
    await this.guard(req);
    // before the setup check, so uploads abandoned before setup was completed are cleared too
    await mkdir(UPLOAD_DIR, { recursive: true, mode: 0o700 });
    for (const name of await readdir(UPLOAD_DIR)) {
      const path = join(UPLOAD_DIR, name);
      if (Date.now() - (await stat(path)).mtimeMs > UPLOAD_MAX_AGE_MS) await rm(path, { force: true });
    }
    await this.requireFreshServer();
    const uploadId = randomUUID();
    await writeFile(uploadPath(uploadId), Buffer.alloc(0), { mode: 0o600 });
    return { uploadId };
  }

  /**
   * Writes one piece at `offset`, which must be the size received so far: a repeated piece is refused, or (two copies
   * racing) written over itself, rather than doubled.
   */
  @Put("restore/uploads/:id")
  async uploadPart(@Param("id", new ZodPipe(idSchema)) id: string, @Query("offset") offset: string, @Req() req: Request): Promise<{ size: number }> {
    // its own counter: a large file is hundreds of pieces, and must not use up the limit of the restore that follows
    await this.guard(req, "setup-upload", 2000);
    await this.requireFreshServer();
    const path = uploadPath(id);
    const size = await stat(path).then((s) => s.size, () => null);
    if (size === null) throw new NotFoundException({ code: "NOT_FOUND", message: "Upload not found" });
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new BadRequestException({ code: "VALIDATION_FAILED", message: "Send the piece as application/octet-stream" });
    if (Number(offset) !== size) throw new ConflictException({ code: "OFFSET_MISMATCH", message: `The server has ${size} bytes`, size });
    if (size + req.body.length > MAX_UPLOAD_BYTES) throw new BadRequestException({ code: "TOO_LARGE", message: "The file is too large" });
    const file = await open(path, "r+");
    try {
      await file.write(req.body, 0, req.body.length, size);
    } finally {
      await file.close();
    }
    return { size: size + req.body.length };
  }

  /**
   * Replaces the empty database with the uploaded backup. The private key is used for this request only; it is never
   * stored or logged. Afterwards the old organization is back and everyone signs in with their usual password.
   */
  @Post("restore")
  async restore(@Body(new ZodPipe(setupRestoreSchema)) body: SetupRestoreRequest, @Req() req: Request): Promise<{ users: number; vaults: number }> {
    await this.guard(req);
    await this.requireFreshServer();
    const path = uploadPath(body.uploadId);
    if (!(await stat(path).then(() => true, () => false))) throw new NotFoundException({ code: "NOT_FOUND", message: "Upload not found" });
    const token = randomUUID();
    if ((await this.redis.client.set(RESTORE_LOCK, token, "EX", RESTORE_LOCK_SECONDS, "NX")) !== "OK") {
      throw new ConflictException({ code: "ALREADY_RUNNING", message: "A restore is running now" });
    }
    let replacing = false;
    try {
      // setup may have been completed in another tab while the file was checked
      return await this.backups.restoreFile(path, body.identity, {
        ip: req.ip,
        beforeReplace: async () => {
          await this.requireFreshServer();
          replacing = true;
        },
      });
    } catch (e) {
      if (e instanceof RestoreError) throw new BadRequestException({ code: e.code, message: e.message });
      throw e;
    } finally {
      // refused before anything changed: the upload stays (for a day), so a wrong key can be corrected without sending
      // the file again. Once the database was replaced, setup is over and the upload is of no further use.
      if (replacing) await rm(path, { force: true });
      await releaseLock(this.redis, RESTORE_LOCK, token);
    }
  }
}
