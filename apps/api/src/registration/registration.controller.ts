import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Post,
  Put,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  createInvitationSchema,
  createUserSchema,
  registerRequestSchema,
  registrationSettingsSchema,
  type CreateInvitationRequest,
  type CreateUserRequest,
  type RegisterRequest,
  type RegistrationMethod,
  type RegistrationSettings,
} from "@pm/validation";
import { Prisma } from "@prisma/client";
import type { Request } from "express";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { INVITE_TTL_MS, hashToken, keyColumns, newToken } from "../auth/key-material";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { MailService } from "../mail/mail.service";

const invalidToken = () => new BadRequestException({ code: "INVALID_TOKEN", message: "This link is invalid or has expired" });
const emailTaken = () => new ConflictException({ code: "EMAIL_TAKEN", message: "An account with this email already exists" });

@Controller()
export class RegistrationController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  private async methods(): Promise<RegistrationMethod[]> {
    const s = await this.prisma.instanceSettings.findUnique({ where: { id: 1 } });
    return (s?.registrationMethods ?? []) as RegistrationMethod[];
  }

  private async requireMethod(method: RegistrationMethod): Promise<void> {
    if (!(await this.methods()).includes(method)) {
      throw new ForbiddenException({ code: "REGISTRATION_DISABLED", message: "This registration method is not enabled" });
    }
  }

  // ---- public ----

  /** What the sign-in screen needs to know. Reveals nothing about accounts. */
  @Get("auth/registration")
  async info() {
    return { open: (await this.methods()).includes("open") };
  }

  /**
   * Creates the account's key material. Three entry points share this endpoint:
   * an admin-created account being activated, an invitation being accepted, or open sign-up.
   */
  @Post("auth/register")
  async register(@Body(new ZodPipe(registerRequestSchema)) body: RegisterRequest, @Req() req: Request) {
    if (!(await this.redis.allow(`register:${req.ip}`, 10, 60))) {
      throw new HttpException({ code: "RATE_LIMITED", message: "Too many requests" }, 429);
    }
    const columns = await keyColumns(body);

    const userId = await this.prisma.$transaction(
      async (tx) => {
        const org = await tx.organization.findFirst({ orderBy: { createdAt: "asc" } });
        if (!org) throw new ForbiddenException({ code: "SETUP_REQUIRED", message: "Setup has not been completed" });

        if (!body.token) {
          await this.requireMethod("open");
          try {
            const user = await tx.user.create({ data: { email: body.email, status: "ACTIVE", ...columns } });
            await tx.membership.create({ data: { orgId: org.id, userId: user.id } });
            await this.audit.append({ actorId: user.id, action: "auth.register.open", outcome: "success", ip: req.ip }, tx);
            return user.id;
          } catch (e) {
            if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw emailTaken();
            throw e;
          }
        }

        // Atomic single use: only one request can flip usedAt.
        const invite = await tx.invitation.findUnique({ where: { tokenHash: hashToken(body.token) } });
        if (!invite || invite.usedAt || invite.expiresAt <= new Date() || invite.email !== body.email) throw invalidToken();
        if (invite.kind !== "ACCOUNT_ACTIVATION" && invite.kind !== "ORG_INVITE") throw invalidToken();
        await this.requireMethod(invite.kind === "ACCOUNT_ACTIVATION" ? "admin_created" : "invite");
        const claimed = await tx.invitation.updateMany({ where: { id: invite.id, usedAt: null }, data: { usedAt: new Date() } });
        if (claimed.count !== 1) throw invalidToken();

        let id: string;
        if (invite.kind === "ACCOUNT_ACTIVATION") {
          const pending = await tx.user.findUnique({ where: { email: body.email } });
          if (!pending || pending.status !== "PENDING_ACTIVATION") throw invalidToken();
          await tx.user.update({ where: { id: pending.id }, data: { status: "ACTIVE", ...columns } });
          id = pending.id;
        } else {
          try {
            const user = await tx.user.create({ data: { email: body.email, status: "ACTIVE", ...columns } });
            await tx.membership.create({ data: { orgId: org.id, userId: user.id } });
            id = user.id;
          } catch (e) {
            if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw emailTaken();
            throw e;
          }
        }
        await this.audit.append(
          { actorId: id, action: `auth.register.${invite.kind === "ACCOUNT_ACTIVATION" ? "activate" : "invite"}`, outcome: "success", ip: req.ip },
          tx,
        );
        return id;
      },
      { maxWait: 10_000, timeout: 15_000 },
    );
    return { userId };
  }

  // ---- administration (organization owner or granted) ----

  @Get("settings/registration")
  @UseGuards(SessionGuard)
  async getSettings(@Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "organization.read");
    return { methods: await this.methods() };
  }

  /** Needs a recent step-up: changing who may join is a security-critical action. */
  @Put("settings/registration")
  @UseGuards(SessionGuard)
  async putSettings(@Body(new ZodPipe(registrationSettingsSchema)) body: RegistrationSettings, @Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "settings.registration.manage", req.session.stepUpAt);
    await this.prisma.$transaction(async (tx) => {
      await tx.instanceSettings.update({ where: { id: 1 }, data: { registrationMethods: body.methods } });
      await this.audit.append(
        {
          actorId: req.session.userId,
          action: "settings.registration.update",
          outcome: "success",
          ip: req.ip,
          detail: { methods: body.methods },
        },
        tx,
      );
    });
    return { methods: body.methods };
  }

  /**
   * Admin-created account. The admin never learns a password: the user opens the one-time
   * link and chooses their own master password, which generates their keys on their device.
   */
  @Post("users")
  @UseGuards(SessionGuard)
  async createUser(@Body(new ZodPipe(createUserSchema)) body: CreateUserRequest, @Req() req: AuthedRequest) {
    const orgId = await this.access.requireOrg(req.session.userId, "member.invite");
    await this.requireMethod("admin_created");
    const { token, tokenHash } = newToken();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    try {
      const userId = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({ data: { email: body.email, status: "PENDING_ACTIVATION" } });
        await tx.membership.create({ data: { orgId, userId: user.id } });
        await tx.invitation.create({
          data: { kind: "ACCOUNT_ACTIVATION", email: body.email, tokenHash, createdBy: req.session.userId, expiresAt },
        });
        await this.audit.append(
          { actorId: req.session.userId, action: "member.create", resource: `user:${user.id}`, outcome: "success", ip: req.ip },
          tx,
        );
        return user.id;
      });
      // With SMTP the link is emailed and the token is not shown to the administrator. Otherwise it is returned once
      // and the administrator delivers the link out of band.
      if (await this.mail.sendInvitation(body.email, token, "activation", expiresAt)) {
        return { userId, emailed: true, expiresAt: expiresAt.toISOString() };
      }
      return { userId, emailed: false, activationToken: token, expiresAt: expiresAt.toISOString() };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw emailTaken();
      throw e;
    }
  }

  @Post("invitations")
  @UseGuards(SessionGuard)
  async invite(@Body(new ZodPipe(createInvitationSchema)) body: CreateInvitationRequest, @Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "member.invite");
    await this.requireMethod("invite");
    if (await this.prisma.user.findUnique({ where: { email: body.email }, select: { id: true } })) throw emailTaken();
    const { token, tokenHash } = newToken();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    await this.prisma.$transaction(async (tx) => {
      await tx.invitation.create({
        data: { kind: "ORG_INVITE", email: body.email, tokenHash, createdBy: req.session.userId, expiresAt },
      });
      await this.audit.append(
        { actorId: req.session.userId, action: "member.invite", outcome: "success", ip: req.ip },
        tx,
      );
    });
    if (await this.mail.sendInvitation(body.email, token, "invite", expiresAt)) {
      return { emailed: true, expiresAt: expiresAt.toISOString() };
    }
    return { emailed: false, inviteToken: token, expiresAt: expiresAt.toISOString() };
  }
}
