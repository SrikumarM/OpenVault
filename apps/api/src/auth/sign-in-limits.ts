import { HttpException, Inject, Injectable } from "@nestjs/common";
import { createHmac } from "node:crypto";
import { AuditService } from "../audit/audit.service";
import { APP_CONFIG, type AppConfig } from "../common/config";
import { RedisService } from "../common/redis.service";
import { SettingsService } from "../settings/settings.service";

const minutes = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));

function refused(code: "RATE_LIMITED" | "ACCOUNT_LOCKED", retryAfter: number): HttpException {
  const wait = retryAfter > 90 ? `${minutes(retryAfter)} minutes` : `${Math.max(1, retryAfter)} seconds`;
  const message =
    code === "ACCOUNT_LOCKED" ? `Too many wrong passwords for this account. Try again in ${wait}.` : `Too many sign-in attempts from your network. Try again in ${wait}.`;
  return new HttpException({ code, message, details: { retryAfter } }, 429);
}

/**
 * Sign-in protection (Settings → Security, ADR-012), two layers:
 *
 * - per address: at most N attempts a minute, right or wrong; going over blocks the address for a cooling period, so
 *   a scanner cannot simply carry on at the start of the next minute;
 * - per account: X wrong passwords within Y minutes, from any address, lock that account for Z minutes (even the right
 *   password is refused until then). A successful sign-in starts the count again; an administrator can end a lock.
 *
 * Keys live under "rl:" in Redis with their own expiry; the account is identified by a keyed hash of the email, so
 * Redis never holds addresses of people.
 */
@Injectable()
export class SignInLimits {
  constructor(
    private readonly redis: RedisService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  accountKey(email: string): string {
    return createHmac("sha256", this.config.AUDIT_HMAC_KEY).update(email.trim().toLowerCase()).digest("hex").slice(0, 32);
  }

  /** Counts an attempt from this address; refuses it while the address is cooling down or over the limit. */
  async checkAddress(ip: string | undefined): Promise<void> {
    const r = this.redis.client;
    const block = `rl:login:block:${ip}`;
    const left = await r.ttl(block);
    if (left > 0) throw refused("RATE_LIMITED", left);
    const perMinute = await this.settings.get<number>("security.login_attempts_per_minute");
    if (await this.redis.allow(`login:ip:${ip}`, perMinute, 60)) return;
    const cooling = (await this.settings.get<number>("security.login_block_minutes")) * 60;
    if (cooling > 0) {
      await r.set(block, "1", "EX", cooling);
      await this.audit.append({ actorId: null, action: "auth.address_blocked", outcome: "denied", ip, detail: { perMinute, minutes: cooling / 60 } }).catch(() => undefined);
      throw refused("RATE_LIMITED", cooling);
    }
    throw refused("RATE_LIMITED", Math.max(1, await r.ttl(`rl:login:ip:${ip}`)));
  }

  /** Refuses a sign-in for an account that is locked. */
  async checkAccount(key: string): Promise<void> {
    const left = await this.redis.client.ttl(`rl:login:lock:${key}`);
    if (left > 0) throw refused("ACCOUNT_LOCKED", left);
  }

  /** A wrong password for this account: counted, and the account is locked when there are too many. */
  async failed(key: string, userId: string | null, ip: string | undefined): Promise<void> {
    const limit = await this.settings.get<number>("security.lockout_attempts");
    if (limit <= 0) return;
    const r = this.redis.client;
    const counter = `rl:login:fail:${key}`;
    const count = await r.incr(counter);
    if (count === 1) await r.expire(counter, (await this.settings.get<number>("security.lockout_window_minutes")) * 60);
    if (count < limit) return;
    const lockMinutes = await this.settings.get<number>("security.lockout_minutes");
    await r.set(`rl:login:lock:${key}`, "1", "EX", lockMinutes * 60);
    await r.del(counter);
    await this.audit.append({ actorId: null, action: "auth.account_locked", resource: userId ? `user:${userId}` : null, outcome: "denied", ip, detail: { attempts: count, minutes: lockMinutes } }).catch(() => undefined);
  }

  /** The right password: the count of wrong ones starts again. */
  async succeeded(key: string): Promise<void> {
    await this.redis.client.del(`rl:login:fail:${key}`);
  }

  /** Seconds until this account may sign in again, or 0. */
  async lockedFor(email: string): Promise<number> {
    return Math.max(0, await this.redis.client.ttl(`rl:login:lock:${this.accountKey(email)}`));
  }

  /** An administrator ends a lock early (and clears the count). */
  async unlock(email: string): Promise<boolean> {
    const key = this.accountKey(email);
    const removed = await this.redis.client.del(`rl:login:lock:${key}`, `rl:login:fail:${key}`);
    return removed > 0;
  }
}
