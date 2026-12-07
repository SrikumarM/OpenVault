import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  Inject,
  OnModuleInit,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { hash, verify } from "@node-rs/argon2";
import {
  changeAccountPasswordSchema,
  changePassphraseSchema,
  changePasswordSchema,
  firstSignInSchema,
  loginRequestSchema,
  mfaEnrollSchema,
  passkeyOptionsSchema,
  passkeySignInSchema,
  type PasskeySignInRequest,
  type PasskeyOptionsRequest,
  preloginRequestSchema,
  recoverCompleteSchema,
  recoverStartSchema,
  stepUpSchema,
  type ChangeAccountPasswordRequest,
  type ChangePassphraseRequest,
  type ChangePasswordRequest,
  type FirstSignInRequest,
  type LoginRequest,
  type MfaEnrollRequest,
  type PreloginRequest,
  type PreloginResponse,
  type RecoverCompleteRequest,
  type RecoverStartRequest,
  type StepUpRequest,
  passkeySignInMfaSchema,
  type PasskeySignInMfaRequest,
} from "@pm/validation";
import type { User } from "@prisma/client";
import type { Request, Response } from "express";
import { AuditService } from "../audit/audit.service";
import { notify } from "../notifications/notifications";

import { APP_CONFIG, type AppConfig } from "../common/config";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { AuthedRequest, SessionGuard } from "./guards";
import { AccessService, STEP_UP_WINDOW_SECONDS } from "../access/access.service";
import { unb64, vaultKdfColumns } from "./key-material";
import { checkSecondFactor } from "./mfa.controller";
import { FirstSignInService, live, notTrusted } from "./first-sign-in";
import { MfaEnrollmentService } from "./mfa-enrollment";
import { PasskeyService } from "./passkeys";
import { SESSION_COOKIE, SESSION_TTL_MS, SessionService } from "./session.service";
import { SignInLimits } from "./sign-in-limits";
import { TRUST_COOKIE, TrustedBrowsers } from "./trusted-browsers";

const DEFAULT_KDF = { alg: "argon2id", m: 65536, t: 3, p: 1 } as const;
const b64 = (x: Uint8Array | null): string | null => (x ? Buffer.from(x).toString("base64url") : null);
const passkeyTicketKey = (ticket: string) => `passkey-mfa:${createHash("sha256").update(ticket).digest("hex")}`;
const trustOfferKey = (csrfToken: string) => `trust-offer:${createHash("sha256").update(csrfToken).digest("hex")}`;
const tooMany = () => new HttpException({ code: "RATE_LIMITED", message: "Too many requests" }, 429);

@Controller("auth")
export class AuthController implements OnModuleInit {
  /** Verified against when the account does not exist, so timing does not reveal which emails are registered. */
  private dummyHash = "";

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly passkeys: PasskeyService,
    private readonly enrollment: MfaEnrollmentService,
    private readonly firstSignIn: FirstSignInService,
    private readonly access: AccessService,
    private readonly limits: SignInLimits,
    private readonly trusted: TrustedBrowsers,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    // A random secret, so no key is known to match it; the verify sites also refuse it outright.
    this.dummyHash = await hash(randomBytes(32).toString("base64url"));
  }

  /** Returns KDF settings. Unknown emails get a stable fake salt so enumeration is not possible. */
  @Post("prelogin")
  @HttpCode(200)
  async prelogin(@Body(new ZodPipe(preloginRequestSchema)) body: PreloginRequest, @Req() req: Request): Promise<PreloginResponse> {
    if (!(await this.redis.allow(`prelogin:ip:${req.ip}`, 60, 60))) throw tooMany();
    const user = await this.prisma.user.findUnique({ where: { email: body.email } });
    // Suspended accounts too, so that once the password is right they can be told why they cannot sign in.
    if (user?.kdfSalt && user.kdfParams && (user.status === "ACTIVE" || user.status === "SUSPENDED")) {
      return { kdfSalt: b64(user.kdfSalt)!, kdfParams: user.kdfParams as PreloginResponse["kdfParams"] };
    }
    // Not signed in yet, with a temporary password from an administrator: that password's salt.
    const temp = user?.status === "PENDING_ACTIVATION" ? await this.prisma.temporaryPassword.findUnique({ where: { userId: user.id } }) : null;
    if (live(temp)) return { kdfSalt: b64(temp.kdfSalt)!, kdfParams: temp.kdfParams as PreloginResponse["kdfParams"] };
    const fake = createHmac("sha256", this.config.AUDIT_HMAC_KEY).update(`prelogin:${body.email}`).digest().subarray(0, 16);
    return { kdfSalt: fake.toString("base64url"), kdfParams: { ...DEFAULT_KDF } };
  }

  /**
   * Passkey sign-in step 1: prove the password, then get a challenge for the registered passkeys.
   * Shares the login rate limits, so it cannot be used to guess passwords more cheaply.
   */
  @Post("passkeys/options")
  @HttpCode(200)
  async passkeyOptions(@Body(new ZodPipe(passkeyOptionsSchema)) body: PasskeyOptionsRequest, @Req() req: Request) {
    await this.limits.checkAddress(req.ip);
    const account = this.limits.accountKey(body.email);
    await this.limits.checkAccount(account);
    const user = await this.prisma.user.findUnique({ where: { email: body.email } });
    const candidate = user?.status === "ACTIVE" && user.authHash ? user.authHash : this.dummyHash;
    const ok = (await verify(candidate, body.authKey)) && candidate !== this.dummyHash;
    if (!user || !ok || user.status !== "ACTIVE") {
      await this.limits.failed(account, user?.id ?? null, req.ip);
      throw new UnauthorizedException({ code: "INVALID_CREDENTIALS", message: "Invalid email or credentials" });
    }
    await this.limits.succeeded(account);
    return this.passkeys.loginOptions(user.id);
  }

  @Post("login")
  @HttpCode(200)
  async login(
    @Body(new ZodPipe(loginRequestSchema)) body: LoginRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    // Sign-in protection: the address's attempts per minute and cooling period, then the account's lock (ADR-012).
    await this.limits.checkAddress(req.ip);
    const account = this.limits.accountKey(body.email);
    await this.limits.checkAccount(account);

    const user = await this.prisma.user.findUnique({ where: { email: body.email } });
    const temp = user?.status === "PENDING_ACTIVATION" ? await this.prisma.temporaryPassword.findUnique({ where: { userId: user.id } }) : null;
    // Suspended accounts are checked too, so they can be told why only once the password is right. An account that has
    // not signed in yet is checked against its temporary password.
    const candidate = live(temp) ? temp.authHash : (user?.status === "ACTIVE" || user?.status === "SUSPENDED") && user.authHash ? user.authHash : this.dummyHash;
    const ok = (await verify(candidate, body.authKey)) && candidate !== this.dummyHash;
    if (ok && user) await this.limits.succeeded(account);

    if (user && ok && live(temp)) {
      // Refused early here too, so nobody sets up keys only to be turned away at /auth/first-sign-in (the binding check).
      if (!(await this.access.mayHandOver(temp.createdBy, user.id))) throw notTrusted();
      // Right temporary password: no session yet. The person's browser creates their keys first (POST /auth/first-sign-in).
      await this.audit.append({ actorId: user.id, action: "auth.login", outcome: "denied", ip: req.ip, detail: { reason: "first_sign_in" } });
      throw new ForbiddenException({
        code: "PASSWORD_SETUP_REQUIRED",
        message: temp.mustChange ? "Choose a password of your own to finish signing in" : "Finish setting up your account",
        details: { ticket: await this.firstSignIn.issue(user.id), mustChange: temp.mustChange, kdfSalt: b64(temp.kdfSalt), kdfParams: temp.kdfParams },
      });
    }

    if (user && ok && user.status === "SUSPENDED") {
      // Only after the right password, so this reveals nothing to someone guessing.
      await this.audit.append({ actorId: user.id, action: "auth.login", outcome: "denied", ip: req.ip, detail: { reason: "suspended" } });
      throw new ForbiddenException({ code: "ACCOUNT_SUSPENDED", message: "Your account is suspended. Ask an administrator of your organization." });
    }
    if (!user || !ok || user.status !== "ACTIVE") {
      await this.audit.append({ actorId: user?.id ?? null, action: "auth.login", outcome: "failure", ip: req.ip });
      if (!ok) await this.limits.failed(account, user?.id ?? null, req.ip);
      throw new UnauthorizedException({ code: "INVALID_CREDENTIALS", message: "Invalid email or credentials" });
    }

    const hasPasskey = (await this.passkeys.count(user.id)) > 0;
    // A browser this person trusted after a password and a code before (ADR-014): the password is enough there.
    const trusted = (user.totpEnabledAt || hasPasskey) && !body.totp && !body.passkey && (await this.trusted.isTrusted(req, user.id));
    // whether a second factor was actually checked here: only then may this browser be trusted
    const checked = !!(user.totpEnabledAt || hasPasskey) && !trusted;
    if (checked) {
      if (!body.totp && !body.passkey) {
        throw new UnauthorizedException({
          code: "MFA_REQUIRED",
          message: "Enter your verification code",
          details: { methods: [...(user.totpEnabledAt ? ["totp"] : []), ...(hasPasskey ? ["passkey"] : [])] },
        });
      }
      // per account, like every other code check: the address limit alone does not stop guessing from many addresses
      if (!(await this.redis.allow(`mfa:${user.id}`, 10, 300))) throw tooMany();
      const second = body.passkey ? await this.passkeys.verifyLogin(user.id, body.passkey) : await checkSecondFactor(this.prisma, this.config, user, body.totp ?? "");
      if (!second) {
        await this.audit.append({ actorId: user.id, action: "auth.login", outcome: "failure", ip: req.ip, detail: { reason: "mfa" } });
        throw new UnauthorizedException({ code: "INVALID_CODE", message: "Invalid verification code" });
      }
    } else if (!user.totpEnabledAt && !hasPasskey && this.config.MFA_REQUIRED) {
      // Right password, but no second factor yet: set one up now. No session until a code from the app proves it works.
      const enroll = await this.enrollment.issue(user);
      throw new ForbiddenException({ code: "MFA_ENROLLMENT_REQUIRED", message: "Set up two-step verification to continue", details: enroll });
    }

    const session = await this.startSession(user, req, res, trusted ? { trustedBrowser: "yes" } : undefined);
    return { ...session, ...(await this.trustOffer(checked, session.csrfToken)) };
  }

  /**
   * After a sign-in with a second factor: may this browser be trusted, and for how long (the app asks). The offer is
   * remembered for that session for 10 minutes, so a sign-in without the code (a trusted browser) cannot renew its trust.
   */
  private async trustOffer(secondFactorUsed: boolean, csrfToken: string): Promise<{ trustOffer?: { days: number } }> {
    if (!secondFactorUsed) return {};
    const days = await this.trusted.days();
    if (days <= 0) return {};
    await this.redis.client.set(trustOfferKey(csrfToken), "1", "EX", 10 * 60);
    return { trustOffer: { days } };
  }

  /**
   * "Trust this browser for N days": right after a sign-in with a second factor (the session is new), the person
   * chooses to skip the code on this browser from now on. Their password is still asked every time.
   */
  @Post("trust-browser")
  @HttpCode(200)
  @UseGuards(SessionGuard)
  async trustBrowser(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    if (!(await this.redis.client.getdel(trustOfferKey(req.session.csrfSecret)))) throw new ForbiddenException({ code: "TOO_LATE", message: "Sign in again to trust this browser" });
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: req.session.userId } });
    if (!user.totpEnabledAt && !(await this.passkeys.count(user.id))) throw new BadRequestException({ code: "NO_SECOND_FACTOR", message: "There is no two-step verification to skip" });
    const done = await this.trusted.trust(req, res, user.id);
    if (!done) throw new BadRequestException({ code: "TRUST_OFF", message: "Your organization does not let browsers be trusted" });
    await this.audit.append({ actorId: user.id, action: "auth.browser_trusted", outcome: "success", ip: req.ip, detail: { until: done.until } });
    return done;
  }

  /** Forgets every browser this person trusted: the next sign-in on each asks for the code again. */
  @Post("trusted-browsers/forget")
  @HttpCode(200)
  @UseGuards(SessionGuard)
  async forgetTrusted(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const removed = await this.trusted.revokeAll(req.session.userId);
    res.clearCookie(TRUST_COOKIE, { path: `${this.config.BASE_PATH}/api` });
    await this.audit.append({ actorId: req.session.userId, action: "auth.browsers_forgotten", outcome: "success", ip: req.ip, detail: { removed } });
    return { removed };
  }

  /**
   * Second half of signing in for someone who had to set up two-step verification: the ticket from the password step
   * and the first code from the authenticator app. Turns it on, starts the session and returns the backup codes once.
   */
  @Post("mfa/enroll")
  @HttpCode(200)
  async enrollAtSignIn(@Body(new ZodPipe(mfaEnrollSchema)) body: MfaEnrollRequest, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.limits.checkAddress(req.ip);
    const { user, backupCodes } = await this.enrollment.complete(body.ticket, body.code, req.ip);
    return { ...(await this.startSession(user, req, res, { mfa: "enrolled" })), backupCodes };
  }

  /**
   * First sign-in with a temporary password: the ticket from the password step, and the key material the person's own
   * browser created (from a password of their own when the administrator required that). Activates the account; the
   * browser then signs in normally with the password it just used.
   */
  @Post("first-sign-in")
  @HttpCode(200)
  async completeFirstSignIn(@Body(new ZodPipe(firstSignInSchema)) body: FirstSignInRequest, @Req() req: Request) {
    await this.limits.checkAddress(req.ip);
    return this.firstSignIn.complete(body, req.ip);
  }

  private async startSession(user: User, req: Request, res: Response, detail?: Record<string, string>) {
    const { token, csrfToken } = await this.sessions.create(user.id, { userAgent: req.headers["user-agent"], ip: req.ip });
    await this.audit.append({ actorId: user.id, action: "auth.login", outcome: "success", ip: req.ip, ...(detail ? { detail } : {}) });
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: this.config.NODE_ENV === "production",
      sameSite: "lax",
      path: this.config.BASE_PATH || "/",
      maxAge: SESSION_TTL_MS,
    });
    return {
      csrfToken,
      user: { id: user.id, email: user.email },
      keys: {
        kdfSalt: b64(user.kdfSalt),
        kdfParams: user.kdfParams,
        vaultKdfSalt: b64(user.vaultKdfSalt),
        vaultKdfParams: user.vaultKdfParams,
        wrappedAccountKey: b64(user.wrappedAccountKey),
        wrappedPrivateKey: b64(user.wrappedPrivateKey),
        publicKey: b64(user.publicKey),
      },
    };
  }

  /**
   * Passkey-only sign-in, step 1: no password, no email. Returns a challenge and the one PRF input for sign-in passkeys,
   * the same for everyone. The body is ignored (older clients still send `{ email }`).
   */
  @Post("passkeys/login/options")
  @HttpCode(200)
  async passkeySignInOptions(@Req() req: Request) {
    await this.limits.checkAddress(req.ip);
    return this.passkeys.signInOptions();
  }

  /**
   * Passkey-only sign-in, step 2. The assertion must carry user verification (PIN or biometric), which is what
   * makes it as strong as password plus a second factor. The reply includes the passkey's envelope, which only the
   * authenticator's PRF output can open.
   */
  @Post("passkeys/login")
  @HttpCode(200)
  async passkeySignIn(
    @Body(new ZodPipe(passkeySignInSchema)) body: PasskeySignInRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.limits.checkAddress(req.ip);
    const found = await this.passkeys.signIn(body.challengeId, body.response);
    if (!found) {
      await this.audit.append({ actorId: null, action: "auth.login", outcome: "failure", ip: req.ip, detail: { method: "passkey" } });
      throw new UnauthorizedException({ code: "INVALID_CREDENTIALS", message: "The passkey could not be verified" });
    }
    // Someone with an authenticator app also gives a code (ADR-014), unless this browser is trusted.
    if (found.user.totpEnabledAt && !(await this.trusted.isTrusted(req, found.user.id))) {
      const ticket = randomBytes(32).toString("base64url");
      await this.redis.client.set(passkeyTicketKey(ticket), JSON.stringify({ userId: found.user.id, credentialId: found.credential.credentialId }), "EX", 5 * 60);
      throw new UnauthorizedException({ code: "MFA_REQUIRED", message: "Enter your verification code", details: { methods: ["totp"], ticket } });
    }
    const session = await this.startSession(found.user, req, res, { method: "passkey" });
    return { ...session, passkey: { credentialId: found.credential.credentialId, envelope: b64(found.credential.prfEnvelope), salt: b64(found.credential.prfSalt) } };
  }

  /** Passkey sign-in, step 3 for someone with an authenticator app: the ticket from the passkey step and a code. */
  @Post("passkeys/login/mfa")
  @HttpCode(200)
  async passkeySignInMfa(@Body(new ZodPipe(passkeySignInMfaSchema)) body: PasskeySignInMfaRequest, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.limits.checkAddress(req.ip);
    const raw = await this.redis.client.get(passkeyTicketKey(body.ticket));
    if (!raw) throw new UnauthorizedException({ code: "TICKET_EXPIRED", message: "That took too long. Sign in with your passkey again." });
    const { userId, credentialId } = JSON.parse(raw) as { userId: string; credentialId: string };
    if (!(await this.redis.allow(`mfa:${userId}`, 10, 300))) throw tooMany();
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    // suspended since the passkey step: no session, like every other way in
    if (user.status !== "ACTIVE") throw new UnauthorizedException({ code: "TICKET_EXPIRED", message: "That took too long. Sign in with your passkey again." });
    if (!(await checkSecondFactor(this.prisma, this.config, user, body.totp))) {
      await this.audit.append({ actorId: user.id, action: "auth.login", outcome: "failure", ip: req.ip, detail: { method: "passkey", reason: "mfa" } });
      throw new UnauthorizedException({ code: "INVALID_CODE", message: "Invalid verification code" });
    }
    // single use: of two requests with good codes (an app code and a backup code), only one starts a session
    if ((await this.redis.client.del(passkeyTicketKey(body.ticket))) !== 1) throw new UnauthorizedException({ code: "TICKET_EXPIRED", message: "That took too long. Sign in with your passkey again." });
    const credential = await this.prisma.webAuthnCredential.findFirstOrThrow({ where: { userId, credentialId } });
    const session = await this.startSession(user, req, res, { method: "passkey" });
    return { ...session, passkey: { credentialId, envelope: b64(credential.prfEnvelope), salt: b64(credential.prfSalt) }, ...(await this.trustOffer(true, session.csrfToken)) };
  }

  /**
   * Until when the confirmed password still counts, so the app asks for it only when an action would need it (and asks
   * "are you sure?" without a password while it still counts). Null when it does not.
   */
  @Get("step-up")
  @UseGuards(SessionGuard)
  stepUpStatus(@Req() req: AuthedRequest) {
    const at = req.session.stepUpAt;
    const until = at ? at.getTime() + STEP_UP_WINDOW_SECONDS * 1000 : 0;
    return { validUntil: until > Date.now() ? new Date(until).toISOString() : null };
  }

  /** Re-enter the password to unlock high-risk actions for a short window (docs/AUTHORIZATION.md section 6). */
  @Post("step-up")
  @HttpCode(204)
  @UseGuards(SessionGuard)
  async stepUp(@Body(new ZodPipe(stepUpSchema)) body: StepUpRequest, @Req() req: AuthedRequest): Promise<void> {
    if (!(await this.redis.allow(`stepup:${req.session.userId}`, 8, 300))) throw tooMany();
    const ok = req.session.user.authHash ? await verify(req.session.user.authHash, body.authKey) : false;
    await this.audit.append({ actorId: req.session.userId, action: "auth.step_up", outcome: ok ? "success" : "failure", ip: req.ip });
    if (!ok) throw new UnauthorizedException({ code: "INVALID_CREDENTIALS", message: "Invalid credentials" });
    await this.sessions.markStepUp(req.session.id);
  }

  /**
   * Master password change. The Account Key stays the same (only re-wrapped), so vault data is untouched.
   * Every session is revoked, including this one.
   */
  @Post("password/change")
  @HttpCode(204)
  @UseGuards(SessionGuard)
  async changePassword(
    @Body(new ZodPipe(changePasswordSchema)) body: ChangePasswordRequest,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const userId = req.session.userId;
    await this.access.requireSelf(userId, "account.password.change");
    if (!(await this.redis.allow(`pwchange:${userId}`, 5, 300))) throw tooMany();
    const ok = req.session.user.authHash ? await verify(req.session.user.authHash, body.currentAuthKey) : false;
    if (!ok) {
      await this.audit.append({ actorId: userId, action: "auth.password_change", outcome: "failure", ip: req.ip });
      throw new UnauthorizedException({ code: "INVALID_CREDENTIALS", message: "Invalid credentials" });
    }
    const authHash = await hash(body.authKey);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { kdfSalt: unb64(body.kdfSalt), kdfParams: body.kdfParams, ...vaultKdfColumns(body), authHash, wrappedAccountKey: unb64(body.wrappedAccountKey) },
      });
      await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date(), endReason: "password_changed" } });
      await notify(tx, userId, "security.password_changed");
      await tx.trustedBrowser.deleteMany({ where: { userId } }); // trusted browsers ask for the code again (ADR-014)
      await this.audit.append({ actorId: userId, action: "auth.password_change", outcome: "success", ip: req.ip }, tx);
    });
    res.clearCookie(SESSION_COOKIE, { path: this.config.BASE_PATH || "/" });
  }

  /**
   * A new account password only. Nothing encrypted depends on it once the vault has its own passphrase. An account
   * that so far used one secret for both keeps unlocking with the old one: it becomes the vault passphrase, so no key
   * has to be re-wrapped. Every session is signed out, like any password change.
   */
  @Post("account-password/change")
  @HttpCode(204)
  @UseGuards(SessionGuard)
  async changeAccountPassword(
    @Body(new ZodPipe(changeAccountPasswordSchema)) body: ChangeAccountPasswordRequest,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const userId = req.session.userId;
    await this.access.requireSelf(userId, "account.password.change");
    if (!(await this.redis.allow(`pwchange:${userId}`, 5, 300))) throw tooMany();
    const u = req.session.user;
    const ok = u.authHash ? await verify(u.authHash, body.currentAuthKey) : false;
    if (!ok) {
      await this.audit.append({ actorId: userId, action: "auth.password_change", outcome: "failure", ip: req.ip });
      throw new UnauthorizedException({ code: "INVALID_CREDENTIALS", message: "Invalid credentials" });
    }
    const keepUnlock = u.vaultKdfSalt ? {} : { vaultKdfSalt: u.kdfSalt, vaultKdfParams: u.kdfParams as object };
    const authHash = await hash(body.authKey);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { kdfSalt: unb64(body.kdfSalt), kdfParams: body.kdfParams, authHash, ...keepUnlock } });
      await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date(), endReason: "password_changed" } });
      await notify(tx, userId, "security.password_changed");
      await tx.trustedBrowser.deleteMany({ where: { userId } }); // trusted browsers ask for the code again (ADR-014)
      await this.audit.append({ actorId: userId, action: "auth.password_change", outcome: "success", ip: req.ip, detail: { only: "account password" } }, tx);
    });
    res.clearCookie(SESSION_COOKIE, { path: this.config.BASE_PATH || "/" });
  }

  /**
   * A new vault passphrase. The server cannot check the old one (it never sees it), so the browser proves it by having
   * opened the Account Key, and the account password confirms the request (step-up). Sessions stay signed in.
   */
  @Post("passphrase/change")
  @HttpCode(204)
  @UseGuards(SessionGuard)
  async changePassphrase(@Body(new ZodPipe(changePassphraseSchema)) body: ChangePassphraseRequest, @Req() req: AuthedRequest): Promise<void> {
    const userId = req.session.userId;
    await this.access.requireSelf(userId, "account.password.change");
    const at = req.session.stepUpAt;
    if (!at || Date.now() - at.getTime() > STEP_UP_WINDOW_SECONDS * 1000) {
      throw new ForbiddenException({ code: "STEP_UP_REQUIRED", message: "Re-enter your account password to continue" });
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { vaultKdfSalt: unb64(body.vaultKdfSalt), vaultKdfParams: body.vaultKdfParams, wrappedAccountKey: unb64(body.wrappedAccountKey) } });
      await notify(tx, userId, "security.passphrase_changed");
      await this.audit.append({ actorId: userId, action: "auth.passphrase_change", outcome: "success", ip: req.ip }, tx);
    });
  }

  /** Step 1 of recovery: the user's recovery envelope. Unknown emails get a same-shaped fake that fails to open. */
  @Post("recover/start")
  @HttpCode(200)
  async recoverStart(@Body(new ZodPipe(recoverStartSchema)) body: RecoverStartRequest, @Req() req: Request) {
    if (!(await this.redis.allow(`recover:ip:${req.ip}`, 20, 60))) throw tooMany();
    const user = await this.prisma.user.findUnique({ where: { email: body.email } });
    if (user?.recoveryEnvelope && user.status === "ACTIVE") return { recoveryEnvelope: b64(user.recoveryEnvelope)! };
    // Same encoding as @pm/crypto wrap(): JSON payload, 12-byte nonce, 48-byte ct (32-byte key + 16-byte tag).
    const fake = createHmac("sha512", this.config.AUDIT_HMAC_KEY).update(`recover:${body.email}`).digest();
    const payload = { v: 1, alg: "A256GCM", kid: "recovery", nonce: fake.subarray(0, 12).toString("base64url"), ct: fake.subarray(12, 60).toString("base64url") };
    return { recoveryEnvelope: Buffer.from(JSON.stringify(payload)).toString("base64url") };
  }

  /**
   * Step 2: the client proves it holds the Recovery Key (one-way derived key), then sets a new
   * master password. There is no server-side way to reset a password without the Recovery Key.
   */
  @Post("recover/complete")
  @HttpCode(204)
  async recoverComplete(@Body(new ZodPipe(recoverCompleteSchema)) body: RecoverCompleteRequest, @Req() req: Request): Promise<void> {
    const emailKey = createHmac("sha256", this.config.AUDIT_HMAC_KEY).update(body.email).digest("hex").slice(0, 32);
    if (!(await this.redis.allow(`recover:ip:${req.ip}`, 20, 60)) || !(await this.redis.allow(`recover:acct:${emailKey}`, 5, 3600))) {
      throw tooMany();
    }
    const user = await this.prisma.user.findUnique({ where: { email: body.email } });
    const candidate = user?.status === "ACTIVE" && user.recoveryAuthHash ? user.recoveryAuthHash : this.dummyHash;
    // An account that is not active, or has no Recovery Key, lands on the dummy hash: never a match.
    const ok = (await verify(candidate, body.recoveryAuthKey)) && candidate !== this.dummyHash;
    if (!user || !ok) {
      await this.audit.append({ actorId: user?.id ?? null, action: "auth.recover", outcome: "failure", ip: req.ip });
      throw new UnauthorizedException({ code: "INVALID_CREDENTIALS", message: "Invalid recovery details" });
    }
    const authHash = await hash(body.authKey);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { kdfSalt: unb64(body.kdfSalt), kdfParams: body.kdfParams, ...vaultKdfColumns(body), authHash, wrappedAccountKey: unb64(body.wrappedAccountKey) },
      });
      await tx.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date(), endReason: "recovered" } });
      await tx.trustedBrowser.deleteMany({ where: { userId: user.id } }); // trusted browsers ask for the code again (ADR-014)
      await notify(tx, user.id, "security.recovered");
      await this.audit.append({ actorId: user.id, action: "auth.recover", outcome: "success", ip: req.ip }, tx);
    });
  }

  /** Key blobs for unlocking after a page reload (the session survives, the in-memory keys do not). */
  @Get("keys")
  @UseGuards(SessionGuard)
  keys(@Req() req: AuthedRequest) {
    const u = req.session.user;
    return {
      kdfSalt: b64(u.kdfSalt),
      kdfParams: u.kdfParams,
      vaultKdfSalt: b64(u.vaultKdfSalt),
      vaultKdfParams: u.vaultKdfParams,
      wrappedAccountKey: b64(u.wrappedAccountKey),
      wrappedPrivateKey: b64(u.wrappedPrivateKey),
      publicKey: b64(u.publicKey),
    };
  }

  @Get("me")
  @UseGuards(SessionGuard)
  async me(@Req() req: AuthedRequest) {
    const membership = await this.prisma.membership.findFirst({
      where: { userId: req.session.userId, suspendedAt: null },
      include: { roles: { include: { role: { select: { name: true } } } } },
    });
    return {
      user: { id: req.session.user.id, email: req.session.user.email },
      csrfToken: req.session.csrfSecret,
      organization: membership ? { id: membership.orgId, owner: membership.isOwner, roles: ["Member", ...membership.roles.map((r) => r.role.name)] } : null,
      permVersion: req.session.user.permVersion,
    };
  }

  @Post("logout")
  @HttpCode(204)
  @UseGuards(SessionGuard)
  async logout(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.sessions.revoke(req.session.id, "signed_out");
    await this.audit.append({ actorId: req.session.userId, action: "auth.logout", outcome: "success", ip: req.ip });
    res.clearCookie(SESSION_COOKIE, { path: this.config.BASE_PATH || "/" });
  }
}
