import { timingSafeEqual } from "node:crypto";
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request } from "express";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { ActiveSession, readCookie, SESSION_COOKIE, SessionService } from "./session.service";

export type AuthedRequest = Request & { session: ActiveSession };

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Authenticates the cookie session and, for unsafe methods, enforces the CSRF token. */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly sessions: SessionService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const { session, ended } = await this.sessions.inspect(readCookie(req.headers.cookie, SESSION_COOKIE));
    if (!session) {
      // The same code as always; for a session that ended, why (so the sign-in screen can say an administrator signed
      // you out, or that it was idle too long, instead of nothing).
      throw new UnauthorizedException({ code: "UNAUTHENTICATED", message: "Authentication required", ...(ended ? { details: { reason: ended } } : {}) });
    }

    if (UNSAFE.has(req.method)) {
      const sent = req.headers["x-csrf-token"];
      if (typeof sent !== "string" || !safeEqual(sent, session.csrfSecret)) {
        throw new ForbiddenException({ code: "CSRF_INVALID", message: "Missing or invalid CSRF token" });
      }
    }
    req.session = session;
    return true;
  }
}

/** Applied globally: state-changing requests must come from the configured web origin. */
@Injectable()
export class OriginGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (!UNSAFE.has(req.method)) return true;
    if (req.headers.origin !== this.config.WEB_ORIGIN) {
      throw new ForbiddenException({ code: "ORIGIN_INVALID", message: "Request origin not allowed" });
    }
    return true;
  }
}
