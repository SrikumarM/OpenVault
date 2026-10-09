import { Body, ConflictException, Controller, ForbiddenException, Get, HttpException, Inject, Post, Req } from "@nestjs/common";
import { setupRequestSchema, type SetupRequest, type SetupStatus } from "@pm/validation";
import type { Request } from "express";
import { AuditService } from "../audit/audit.service";
import { safeEqual } from "../auth/guards";
import { keyColumns } from "../auth/key-material";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { RbacService } from "../rbac/rbac.service";
import { RedisService } from "../common/redis.service";

const b = (s: string): Buffer => Buffer.from(s, "base64url");

@Controller("setup")
export class SetupController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly rbac: RbacService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get("status")
  async status(): Promise<SetupStatus> {
    const s = await this.prisma.instanceSettings.findUnique({ where: { id: 1 } });
    return { setupRequired: !s?.setupCompleted };
  }

  /** First-run only: creates the owner account and organization. Works exactly once. */
  @Post()
  async setup(@Body(new ZodPipe(setupRequestSchema)) body: SetupRequest, @Req() req: Request): Promise<{ userId: string }> {
    if (!(await this.redis.allow(`setup:${req.ip}`, 10, 60))) {
      throw new HttpException({ code: "RATE_LIMITED", message: "Too many requests" }, 429);
    }
    if (this.config.SETUP_TOKEN) {
      const sent = req.headers["x-setup-token"];
      if (typeof sent !== "string" || !safeEqual(sent, this.config.SETUP_TOKEN)) {
        throw new ForbiddenException({ code: "SETUP_TOKEN_INVALID", message: "Invalid setup token" });
      }
    }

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
}
