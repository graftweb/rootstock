import { DurableObject } from "cloudflare:workers";
import type { PlatformEnv } from "./env.js";
import { Buckets, type RateLimit } from "./ratelimit.js";

/*
 * The global token buckets of one app or tenant (see ratelimit.ts). Buckets are kept in memory:
 * when the object is evicted or restarted they start full again, which admits at most one more
 * burst. Limits come with each call, so a configuration change applies at once.
 */
export class RateLimitObject extends DurableObject<PlatformEnv> {
  private readonly buckets = new Buckets();

  /** Lease up to `want` tokens of the bucket `key`. */
  take(key: string, limit: RateLimit, want: number): { granted: number; waitMs: number } {
    return this.buckets.take(key, limit, Math.max(1, Math.floor(want)));
  }
}
