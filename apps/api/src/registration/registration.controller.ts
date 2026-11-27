import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Inject,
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
  type TemporaryPasswordRequest,
} from "@pm/validation";
import { hash } from "@node-rs/argon2";
import { Prisma } from "@prisma/client";
import type { Request } from "express";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { TEMPORARY_PASSWORD_TTL_MS, notTrusted } from "../auth/first-sign-in";
import { INVITE_TTL_MS, hashToken, keyColumns, newToken } from "../auth/key-material";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { MailService } from "../mail/mail.service";
import { RbacService, type GivenRole } from "../rbac/rbac.service";

const invalidToken = () => new BadRequestException({ code: "INVALID_TOKEN", message: "This link is invalid or has expired" });
const emailTaken = () => new ConflictException({ code: "EMAIL_TAKEN", message: "An account with this email already exists" });

/**
 * The roles an invitation carries, and who chose them. That person, not whoever renewed the link, is the one who must
 * still be able to give them when the invitation is accepted. `knownBy` is whoever was shown the link (not emailed): it
 * then opens no more than they could give themselves.
 */
export function invitedRoles(payload: Prisma.JsonValue | null): { roleIds: string[]; givenBy: string | null; knownBy: string | null } {
  const o = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const roleIds = Array.isArray(o.roleIds) ? o.roleIds.filter((x): x is string => typeof x === "string") : [];
  return { roleIds, givenBy: typeof o.givenBy === "string" ? o.givenBy : null, knownBy: typeof o.knownBy === "string" ? o.knownBy : null };
}

/** Records who is about to be shown a link because no email went out. Only after the send failed, so an emailed link is never held to it. */
export function shownTo(prisma: PrismaService, tokenHash: string, payload: Prisma.JsonObject | null, userId: string) {
  return prisma.invitation.update({ where: { tokenHash }, data: { payload: { ...payload, knownBy: userId } } });
}

@Controller()
export class RegistrationController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly rbac: RbacService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Gives the roles chosen when someone was added, in the transaction that adds them, and says so in the audit log. */
  private async giveRoles(tx: Prisma.TransactionClient, membershipId: string, userId: string, roles: GivenRole[], actorId: string, via: "create" | "invitation", ip?: string) {
    if (!roles.length) return;
    await tx.memberRole.createMany({ data: roles.map((r) => ({ membershipId, roleId: r.id })) });
    await this.audit.append({ actorId, action: "role.assign", resource: `user:${userId}`, outcome: "success", ip, detail: { roles: roles.map((r) => r.name), via } }, tx);
  }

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
    return { open: (await this.methods()).includes("open"), mfaRequired: this.config.MFA_REQUIRED };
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
        let joined: string | null = null;
        const chosen = invitedRoles(invite.payload);
        if (invite.kind === "ACCOUNT_ACTIVATION") {
          const pending = await tx.user.findUnique({ where: { email: body.email } });
          if (!pending || pending.status !== "PENDING_ACTIVATION") throw invalidToken();
          // A link an administrator saw opens no more than they could give; the throw also undoes the claim above.
          if (chosen.knownBy && !(await this.access.mayHandOver(chosen.knownBy, pending.id))) throw notTrusted();
          await tx.user.update({ where: { id: pending.id }, data: { status: "ACTIVE", ...columns } });
          await tx.temporaryPassword.deleteMany({ where: { userId: pending.id } });
          id = pending.id;
        } else {
          try {
            const user = await tx.user.create({ data: { email: body.email, status: "ACTIVE", ...columns } });
            joined = (await tx.membership.create({ data: { orgId: org.id, userId: user.id } })).id;
            id = user.id;
          } catch (e) {
            if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw emailTaken();
            throw e;
          }
        }
        // Roles chosen with the invitation, as far as whoever chose them can still give them, and whoever saw the link too.
        const giver = chosen.givenBy ?? invite.createdBy;
        let roles = joined ? await this.rbac.rolesStillGivable(giver, org.id, chosen.roleIds, tx) : [];
        if (roles.length && chosen.knownBy && chosen.knownBy !== giver) {
          const theirs = new Set((await this.rbac.rolesStillGivable(chosen.knownBy, org.id, chosen.roleIds, tx)).map((r) => r.id));
          roles = roles.filter((r) => theirs.has(r.id));
        }
        await this.audit.append(
          {
            actorId: id,
            action: `auth.register.${invite.kind === "ACCOUNT_ACTIVATION" ? "activate" : "invite"}`,
            outcome: "success",
            ip: req.ip,
            ...(roles.length ? { detail: { roles: roles.map((r) => r.name) } } : {}),
          },
          tx,
        );
        if (joined) await this.giveRoles(tx, joined, id, roles, giver, "invitation", req.ip);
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
   * Admin-created account, in one of two ways. Either with a temporary password (as cloud consoles do): the
   * administrator's browser sends only a login key derived from it, and the account gets its keys when its owner signs in
   * for the first time, in their own browser, usually choosing a password of their own then (`mustChange`). Or with a
   * one-time activation link, with which the owner chooses their password and the administrator never knows one.
   */
  @Post("users")
  @UseGuards(SessionGuard)
  async createUser(@Body(new ZodPipe(createUserSchema)) body: CreateUserRequest, @Req() req: AuthedRequest) {
    const orgId = await this.access.requireOrg(req.session.userId, "member.invite");
    await this.requireMethod("admin_created");
    // Checked before anything is created, so a refusal leaves no half-made account behind.
    const roles = await this.rbac.rolesToGive(req.session.userId, orgId, body.roleIds, req.session.stepUpAt);
    if (body.temporaryPassword) return this.createWithPassword(orgId, body.email, body.temporaryPassword, roles, req);
    const { token, tokenHash } = newToken();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    try {
      const userId = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({ data: { email: body.email, status: "PENDING_ACTIVATION" } });
        const m = await tx.membership.create({ data: { orgId, userId: user.id } });
        await tx.invitation.create({
          data: { kind: "ACCOUNT_ACTIVATION", email: body.email, tokenHash, createdBy: req.session.userId, expiresAt },
        });
        await this.audit.append(
          { actorId: req.session.userId, action: "member.create", resource: `user:${user.id}`, outcome: "success", ip: req.ip, ...(roles.length ? { detail: { roles: roles.map((r) => r.name) } } : {}) },
          tx,
        );
        await this.giveRoles(tx, m.id, user.id, roles, req.session.userId, "create", req.ip);
        return user.id;
      });
      // With SMTP the link is emailed and the token is not shown to the administrator. Otherwise it is returned once
      // and the administrator delivers the link out of band.
      if (await this.mail.sendInvitation(body.email, token, "activation", expiresAt)) {
        return { userId, emailed: true, expiresAt: expiresAt.toISOString() };
      }
      await shownTo(this.prisma, tokenHash, null, req.session.userId);
      return { userId, emailed: false, activationToken: token, expiresAt: expiresAt.toISOString() };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw emailTaken();
      throw e;
    }
  }

  private async createWithPassword(orgId: string, email: string, temp: TemporaryPasswordRequest, roles: GivenRole[], req: AuthedRequest) {
    const expiresAt = new Date(Date.now() + TEMPORARY_PASSWORD_TTL_MS);
    const authHash = await hash(temp.authKey);
    try {
      const userId = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({ data: { email, status: "PENDING_ACTIVATION" } });
        const m = await tx.membership.create({ data: { orgId, userId: user.id } });
        await tx.temporaryPassword.create({
          data: { userId: user.id, kdfSalt: Buffer.from(temp.kdfSalt, "base64url"), kdfParams: temp.kdfParams, authHash, mustChange: temp.mustChange, createdBy: req.session.userId, expiresAt },
        });
        await this.audit.append(
          {
            actorId: req.session.userId,
            action: "member.create",
            resource: `user:${user.id}`,
            outcome: "success",
            ip: req.ip,
            detail: { method: "temporary_password", mustChange: temp.mustChange, ...(roles.length ? { roles: roles.map((r) => r.name) } : {}) },
          },
          tx,
        );
        await this.giveRoles(tx, m.id, user.id, roles, req.session.userId, "create", req.ip);
        return user.id;
      });
      return { userId, temporaryPassword: { expiresAt: expiresAt.toISOString(), mustChange: temp.mustChange } };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw emailTaken();
      throw e;
    }
  }

  @Post("invitations")
  @UseGuards(SessionGuard)
  async invite(@Body(new ZodPipe(createInvitationSchema)) body: CreateInvitationRequest, @Req() req: AuthedRequest) {
    const orgId = await this.access.requireOrg(req.session.userId, "member.invite");
    await this.requireMethod("invite");
    if (await this.prisma.user.findUnique({ where: { email: body.email }, select: { id: true } })) throw emailTaken();
    const roles = await this.rbac.rolesToGive(req.session.userId, orgId, body.roleIds, req.session.stepUpAt);
    const { token, tokenHash } = newToken();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    const payload = roles.length ? { roleIds: roles.map((r) => r.id), givenBy: req.session.userId } : null;
    await this.prisma.$transaction(async (tx) => {
      await tx.invitation.create({
        data: { kind: "ORG_INVITE", email: body.email, tokenHash, createdBy: req.session.userId, expiresAt, ...(payload ? { payload } : {}) },
      });
      await this.audit.append(
        { actorId: req.session.userId, action: "member.invite", outcome: "success", ip: req.ip, ...(roles.length ? { detail: { roles: roles.map((r) => r.name) } } : {}) },
        tx,
      );
    });
    if (await this.mail.sendInvitation(body.email, token, "invite", expiresAt)) {
      return { emailed: true, expiresAt: expiresAt.toISOString() };
    }
    await shownTo(this.prisma, tokenHash, payload, req.session.userId);
    return { emailed: false, inviteToken: token, expiresAt: expiresAt.toISOString() };
  }
}
