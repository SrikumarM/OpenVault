import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable } from "@nestjs/common";
import type { Request } from "express";
import { AuditService } from "../audit/audit.service";
import { SettingsService } from "../settings/settings.service";
import { APP_CONFIG, type AppConfig } from "./config";
import { ipAllowed } from "./ip-allowlist";
import { RedisService } from "./redis.service";

/**
 * Applied to every request, sign-in included: when the organization lists allowed addresses (Settings → Security), a
 * request from anywhere else is refused. Health checks and the sign-in page's name and look stay open. IP_ALLOWLIST_DISABLED=true in the
 * environment switches the list off, for an administrator who locked everyone out.
 */
@Injectable()
export class IpAllowlistGuard implements CanActivate {
  constructor(
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.config.IP_ALLOWLIST_DISABLED) return true;
    const req = ctx.switchToHttp().getRequest<Request>();
    // Health checks, and the name and look of the sign-in page (the web server asks for them itself, from its own
    // address; nothing in them is secret).
    // The whole path: a route ending in a parameter (/items/health) must not borrow an open path's name.
    if (req.method === "GET" && /^\/api\/v1\/(health|settings\/public|branding\/logo)\/?$/.test(req.path)) return true;
    const list = await this.settings.get<string[]>("security.ip_allowlist");
    if (ipAllowed(list, req.ip)) return true;
    // one audit event per address and minute, so a scan cannot flood the log
    if (await this.redis.allow(`ipdenied:${req.ip}`, 1, 60).catch(() => false)) {
      await this.audit.append({ actorId: null, action: "security.ip_denied", outcome: "denied", ip: req.ip, detail: { path: req.path } }).catch(() => undefined);
    }
    throw new ForbiddenException({ code: "IP_NOT_ALLOWED", message: "This network is not allowed to use the app. Ask your administrator." });
  }
}
