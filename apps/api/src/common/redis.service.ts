import { Inject, Injectable, OnModuleDestroy } from "@nestjs/common";
import Redis from "ioredis";
import { APP_CONFIG, type AppConfig } from "./config";

@Injectable()
export class RedisService implements OnModuleDestroy {
  readonly client: Redis;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.client = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: false });
  }

  /**
   * Fixed-window counter. Returns true when the call is allowed.
   * Fails closed: if Redis is unreachable the caller gets an error, not a free pass.
   */
  async allow(key: string, limit: number, windowSeconds: number): Promise<boolean> {
    const k = `rl:${key}`;
    const count = await this.client.incr(k);
    if (count === 1) await this.client.expire(k, windowSeconds);
    return count <= limit;
  }

  async onModuleDestroy(): Promise<void> {
    this.client.disconnect();
  }
}
