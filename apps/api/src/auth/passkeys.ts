import { createHmac, randomBytes } from "node:crypto";
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { idSchema, passkeyRegisterOptionsSchema, passkeyVerifySchema, type PasskeyRegisterOptionsRequest, type PasskeyVerifyRequest } from "@pm/validation";
import { AccessService, STEP_UP_WINDOW_SECONDS } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { notify } from "../notifications/notifications";
import { AuthedRequest, SessionGuard } from "./guards";

const CHALLENGE_TTL_S = 300;
const MAX_PASSKEYS = 10;

/**
 * WebAuthn as a second factor. A passkey cannot unlock the vault: the vault key comes from the master
 * password, and a passkey signature carries no key material. It only proves possession of the device.
 */
@Injectable()
export class PasskeyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private get rpID(): string {
    return this.config.WEBAUTHN_RP_ID ?? new URL(this.config.WEB_ORIGIN).hostname;
  }

  count(userId: string): Promise<number> {
    return this.prisma.webAuthnCredential.count({ where: { userId } });
  }

  private async keep(kind: "reg" | "auth", userId: string, challenge: string): Promise<void> {
    await this.redis.client.set(`wa:${kind}:${userId}`, challenge, "EX", CHALLENGE_TTL_S);
  }

  /** Single use: a challenge cannot be replayed. */
  private async take(kind: "reg" | "auth", userId: string): Promise<string | null> {
    return this.redis.client.getdel(`wa:${kind}:${userId}`);
  }

  async registrationOptions(user: { id: string; email: string }, signIn = false) {
    if ((await this.count(user.id)) >= MAX_PASSKEYS) throw new BadRequestException({ code: "TOO_MANY_PASSKEYS", message: "Passkey limit reached" });
    const existing = await this.prisma.webAuthnCredential.findMany({ where: { userId: user.id } });
    const options = await generateRegistrationOptions({
      rpName: "Password Manager",
      rpID: this.rpID,
      userName: user.email,
      userID: new TextEncoder().encode(user.id),
      attestationType: "none",
      excludeCredentials: existing.map((c) => ({ id: c.credentialId, transports: c.transports })),
      // A passkey that can sign in on its own must prove the user is present AND verified (PIN or biometric).
      authenticatorSelection: { residentKey: "discouraged", userVerification: signIn ? "required" : "preferred" },
    });
    await this.keep("reg", user.id, options.challenge);
    return options;
  }

  async register(user: { id: string }, body: PasskeyVerifyRequest): Promise<{ id: string }> {
    const challenge = await this.take("reg", user.id);
    if (!challenge) throw new BadRequestException({ code: "CHALLENGE_EXPIRED", message: "Start again" });
    let verified;
    try {
      verified = await verifyRegistrationResponse({
        response: body.response as unknown as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: this.config.WEB_ORIGIN,
        expectedRPID: this.rpID,
        requireUserVerification: !!body.prf,
      });
    } catch {
      throw new BadRequestException({ code: "PASSKEY_INVALID", message: "The passkey could not be verified" });
    }
    if (!verified.verified) throw new BadRequestException({ code: "PASSKEY_INVALID", message: "The passkey could not be verified" });
    const c = verified.registrationInfo.credential;
    const row = await this.prisma.webAuthnCredential.create({
      data: { userId: user.id, credentialId: c.id, publicKey: Buffer.from(c.publicKey), counter: c.counter, transports: c.transports ?? [], name: body.name,
        ...(body.prf ? { prfSalt: Buffer.from(body.prf.salt, "base64url"), prfEnvelope: Buffer.from(body.prf.envelope, "base64url") } : {}),
      },
    });
    return { id: row.id };
  }

  async loginOptions(userId: string) {
    const creds = await this.prisma.webAuthnCredential.findMany({ where: { userId } });
    if (creds.length === 0) throw new BadRequestException({ code: "NO_PASSKEY", message: "No passkey is registered" });
    const options = await generateAuthenticationOptions({
      rpID: this.rpID,
      allowCredentials: creds.map((c) => ({ id: c.credentialId, transports: c.transports })),
      userVerification: "preferred",
    });
    await this.keep("auth", userId, options.challenge);
    return options;
  }

  /**
   * Passkey-only sign-in, step 1. Takes only an email, so unknown emails and accounts without a sign-in passkey get a
   * deterministic fake credential of the same shape, which keeps the answer from revealing who has an account.
   */
  async signInOptions(email: string) {
    const user = await this.prisma.user.findUnique({ where: { email }, select: { id: true, status: true } });
    const creds =
      user?.status === "ACTIVE"
        ? await this.prisma.webAuthnCredential.findMany({ where: { userId: user.id, prfEnvelope: { not: null } }, orderBy: { createdAt: "asc" } })
        : [];
    const fake = (label: string) => createHmac("sha256", this.config.AUDIT_HMAC_KEY).update(`${label}:${email}`).digest().toString("base64url");
    const list = creds.length
      ? creds.map((c) => ({ id: c.credentialId, transports: c.transports as never, salt: Buffer.from(c.prfSalt ?? []).toString("base64url") }))
      : [{ id: fake("pk-fake-id"), transports: undefined, salt: fake("pk-fake-salt") }];
    const options = await generateAuthenticationOptions({
      rpID: this.rpID,
      allowCredentials: list.map((c) => ({ id: c.id, transports: c.transports })),
      userVerification: "required",
    });
    const challengeId = randomBytes(16).toString("base64url");
    await this.redis.client.set(`wa:login:${challengeId}`, options.challenge, "EX", CHALLENGE_TTL_S);
    return { challengeId, options, prfSalts: Object.fromEntries(list.map((c) => [c.id, c.salt])) };
  }

  /** Passkey-only sign-in, step 2. Returns the credential and its owner, or null. The challenge is single use. */
  async signIn(challengeId: string, response: Record<string, unknown>) {
    const challenge = await this.redis.client.getdel(`wa:login:${challengeId}`);
    if (!challenge) return null;
    const id = typeof response.id === "string" ? response.id : "";
    const cred = await this.prisma.webAuthnCredential.findFirst({ where: { credentialId: id, prfEnvelope: { not: null } }, include: { user: true } });
    if (!cred || cred.user.status !== "ACTIVE") return null;
    try {
      const v = await verifyAuthenticationResponse({
        response: response as unknown as AuthenticationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: this.config.WEB_ORIGIN,
        expectedRPID: this.rpID,
        credential: { id: cred.credentialId, publicKey: new Uint8Array(cred.publicKey), counter: cred.counter, transports: cred.transports as never },
        requireUserVerification: true,
      });
      if (!v.verified) return null;
      await this.prisma.webAuthnCredential.update({ where: { id: cred.id }, data: { counter: v.authenticationInfo.newCounter, lastUsedAt: new Date() } });
      return { user: cred.user, credential: cred };
    } catch {
      return null;
    }
  }

  /** True when the response is a fresh, valid assertion by one of the user's credentials. */
  async verifyLogin(userId: string, response: Record<string, unknown>): Promise<boolean> {
    const challenge = await this.take("auth", userId);
    if (!challenge) return false;
    const id = typeof response.id === "string" ? response.id : "";
    const cred = await this.prisma.webAuthnCredential.findFirst({ where: { userId, credentialId: id } });
    if (!cred) return false;
    try {
      const v = await verifyAuthenticationResponse({
        response: response as unknown as AuthenticationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: this.config.WEB_ORIGIN,
        expectedRPID: this.rpID,
        credential: { id: cred.credentialId, publicKey: new Uint8Array(cred.publicKey), counter: cred.counter, transports: cred.transports as never },
        requireUserVerification: false,
      });
      if (!v.verified) return false;
      await this.prisma.webAuthnCredential.update({ where: { id: cred.id }, data: { counter: v.authenticationInfo.newCounter, lastUsedAt: new Date() } });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Your own passkeys (own scope). Registering is bound to the session: the WebAuthn ceremony runs on your device for your
 * account, and no route here takes a user id, so nobody can add a passkey to someone else. Changing them needs
 * `account.passkeys.manage` (the Member role has it unless the organization took it out); an administrator can only
 * remove someone's passkeys, with `member.reset_passkeys`.
 */
@Controller("auth/passkeys")
@UseGuards(SessionGuard)
export class PasskeysController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly passkeys: PasskeyService,
    private readonly access: AccessService,
  ) {}

  private async allowed(req: AuthedRequest): Promise<void> {
    await this.access.requireSelf(req.session.userId, "account.passkeys.manage");
    this.requireStepUp(req);
  }

  private requireStepUp(req: AuthedRequest): void {
    const at = req.session.stepUpAt;
    if (!at || Date.now() - at.getTime() > STEP_UP_WINDOW_SECONDS * 1000) {
      throw new ForbiddenException({ code: "STEP_UP_REQUIRED", message: "Re-enter your password to continue" });
    }
  }

  @Get()
  async list(@Req() req: AuthedRequest) {
    const rows = await this.prisma.webAuthnCredential.findMany({ where: { userId: req.session.userId }, orderBy: { createdAt: "asc" } });
    return { passkeys: rows.map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt.toISOString(), signIn: !!p.prfEnvelope, lastUsedAt: p.lastUsedAt?.toISOString() ?? null })) };
  }

  @Post("register/options")
  @HttpCode(200)
  async registerOptions(@Body() raw: unknown, @Req() req: AuthedRequest) {
    await this.allowed(req);
    const body = new ZodPipe(passkeyRegisterOptionsSchema).transform(raw ?? {}) as PasskeyRegisterOptionsRequest;
    return this.passkeys.registrationOptions(req.session.user, !!body.signIn);
  }

  @Post("register/verify")
  @HttpCode(201)
  async registerVerify(@Body(new ZodPipe(passkeyVerifySchema)) body: PasskeyVerifyRequest, @Req() req: AuthedRequest) {
    await this.allowed(req);
    const created = await this.passkeys.register(req.session.user, body);
    await notify(this.prisma, req.session.userId, "security.passkey_added", { name: body.name });
    await this.audit.append({ actorId: req.session.userId, action: "auth.passkey_add", outcome: "success", ip: req.ip });
    return created;
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    await this.allowed(req);
    const { count } = await this.prisma.webAuthnCredential.deleteMany({ where: { id, userId: req.session.userId } });
    if (count !== 1) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
    await notify(this.prisma, req.session.userId, "security.passkey_removed");
    await this.audit.append({ actorId: req.session.userId, action: "auth.passkey_remove", outcome: "success", ip: req.ip });
  }
}
