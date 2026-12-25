/*
 * Token buckets per key, in the isolate. On Cloudflare each isolate counts for itself, so this is a
 * guard against a single client flooding an app, not an exact global quota.
 */
export interface RateLimit {
  /** Tokens added per second. */
  rate: number;
  /** Bucket size. */
  burst: number;
}

/** Per app; anonymous requests (public paths) have their own, smaller bucket. */
export const APP_RATE: RateLimit = { rate: 100, burst: 200 };
export const ANONYMOUS_RATE: RateLimit = { rate: 20, burst: 40 };

const MAX_BUCKETS = 10_000;
const buckets = new Map<string, { tokens: number; at: number }>();

/** Take a token; resolves to 0 when allowed, else the seconds to wait. */
export function take(key: string, limit: RateLimit, now = Date.now()): number {
  let b = buckets.get(key);
  if (!b) {
    if (buckets.size >= MAX_BUCKETS) buckets.delete(buckets.keys().next().value!);
    b = { tokens: limit.burst, at: now };
    buckets.set(key, b);
  }
  b.tokens = Math.min(limit.burst, b.tokens + ((now - b.at) / 1000) * limit.rate);
  b.at = now;
  if (b.tokens >= 1) {
    b.tokens -= 1;
    return 0;
  }
  return Math.ceil((1 - b.tokens) / limit.rate);
}
