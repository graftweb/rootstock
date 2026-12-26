import { describe, expect, it } from "vitest";
import { RootstockError } from "@graftweb/rootstock-protocol";
import {
  Buckets,
  DEFAULT_RATE_LIMITS,
  Leases,
  addressKey,
  appLimits,
  callerKey,
  checkWithinCeiling,
  clientAddress,
  clientIp,
  countsAsFailure,
  createLimiter,
  describeAppLimits,
  leaseSize,
  parseAppLimitSettings,
  rateLimits,
  type LeaseSource,
  type RateLimit,
} from "../src/ratelimit.js";

/** A RateLimitObject in memory, counting the calls it gets. */
function source(now: () => number): LeaseSource & { calls: number; fail: boolean } {
  const buckets = new Buckets();
  return {
    calls: 0,
    fail: false,
    async take(object, key, limit, want) {
      this.calls++;
      if (this.fail) throw new Error("unreachable");
      return buckets.take(object + " " + key, limit, want, now());
    },
  };
}

async function admitted(n: number, take: () => Promise<number>): Promise<number> {
  let ok = 0;
  for (let i = 0; i < n; i++) if ((await take()) === 0) ok++;
  return ok;
}

describe("buckets", () => {
  it("refill over time and report the wait for the next token", () => {
    const b = new Buckets();
    const limit = { rate: 1, burst: 2 };
    expect(b.take("k", limit, 1, 0)).toEqual({ granted: 1, waitMs: 0 });
    expect(b.take("k", limit, 1, 0)).toEqual({ granted: 1, waitMs: 0 });
    expect(b.take("k", limit, 1, 0)).toEqual({ granted: 0, waitMs: 1000 });
    expect(b.peek("k", limit, 500)).toBe(500);
    expect(b.take("k", limit, 1, 1000).granted).toBe(1);
  });

  it("grant at most the whole tokens there are", () => {
    const b = new Buckets();
    const limit = { rate: 10, burst: 5 };
    expect(b.take("k", limit, 3, 0).granted).toBe(3);
    expect(b.take("k", limit, 3, 0).granted).toBe(2);
    expect(b.take("k", limit, 3, 0).granted).toBe(0);
  });

  it("drop the least recently used bucket when full", () => {
    const b = new Buckets(2);
    const limit = { rate: 1, burst: 1 };
    b.take("a", limit, 1, 0);
    b.take("b", limit, 1, 0);
    b.take("a", limit, 1, 0);
    b.take("c", limit, 1, 0); // drops b
    expect(b.peek("a", limit, 0)).toBeGreaterThan(0);
    expect(b.peek("b", limit, 0)).toBe(0);
  });
});

describe("leases", () => {
  const limit: RateLimit = { rate: 100, burst: 200 };

  it("are a share of a second's tokens", () => {
    expect(leaseSize(limit)).toBe(5);
    expect(leaseSize({ rate: 5, burst: 10 })).toBe(1);
    expect(leaseSize({ rate: 1000, burst: 20 })).toBe(20);
  });

  it("never admit more than the global bucket across isolates", async () => {
    let t = 0;
    const now = () => t;
    const object = source(now);
    const isolates = [new Leases(now), new Leases(now), new Leases(now)];
    let ok = 0;
    for (let i = 0; i < 300; i++) if ((await isolates[i % 3]!.take(object, "app:t:a", "app", limit)) === 0) ok++;
    expect(ok).toBe(200);
    // Most requests use a lease: one call to the object per lease.
    expect(object.calls).toBeLessThan(300 / 4);
    t += 1000;
    ok = await admitted(150, () => isolates[0]!.take(object, "app:t:a", "app", limit));
    expect(ok).toBe(100);
  });

  it("refuse locally while the object refuses", async () => {
    let t = 0;
    const now = () => t;
    const object = source(now);
    const leases = new Leases(now);
    const small = { rate: 1, burst: 1 };
    expect(await leases.take(object, "o", "k", small)).toBe(0);
    expect(await leases.take(object, "o", "k", small)).toBe(1000);
    const calls = object.calls;
    t = 400;
    expect(await leases.take(object, "o", "k", small)).toBe(600);
    expect(object.calls).toBe(calls);
    t = 1000;
    expect(await leases.take(object, "o", "k", small)).toBe(0);
  });

  it("drop tokens left unused after a second", async () => {
    let t = 0;
    const now = () => t;
    const object = source(now);
    const leases = new Leases(now);
    await leases.take(object, "o", "k", limit);
    const calls = object.calls;
    t = 1500;
    await leases.take(object, "o", "k", limit);
    expect(object.calls).toBe(calls + 1);
  });

  it("share one fetch among concurrent takers, so a burst does not drain the global bucket", async () => {
    const now = () => 0;
    const object = source(now);
    const leases = new Leases(now);
    const results = await Promise.all(Array.from({ length: 150 }, () => leases.take(object, "o", "k", limit)));
    expect(results.filter((w) => w === 0)).toHaveLength(150);
    expect(object.calls).toBe(30);
  });

  it("count in the isolate when the object cannot be reached", async () => {
    const now = () => 0;
    const object = source(now);
    object.fail = true;
    const leases = new Leases(now);
    expect(await admitted(5, () => leases.take(object, "o", "k", { rate: 1, burst: 3 }))).toBe(3);
    expect(await admitted(5, () => leases.take(undefined, "o", "k2", { rate: 1, burst: 2 }))).toBe(2);
  });
});

describe("callers", () => {
  it("are users, apps and addresses; the host has none", () => {
    expect(callerKey({ kind: "user-delegated", userId: "alice", appId: "a" }, "1.2.3.4")).toBe("user:alice");
    expect(callerKey({ kind: "client", userId: "alice" }, undefined)).toBe("user:alice");
    expect(callerKey({ kind: "client" }, "1.2.3.4")).toBe("address:1.2.3.4");
    expect(callerKey({ kind: "client" }, undefined)).toBeUndefined();
    expect(callerKey({ kind: "app", appId: "x.y" }, "1.2.3.4")).toBe("app:x.y");
    expect(callerKey({ kind: "anonymous" }, "1.2.3.4")).toBe("address:1.2.3.4");
    expect(callerKey({ kind: "anonymous" }, undefined)).toBeUndefined();
    expect(callerKey({ kind: "host" }, "1.2.3.4")).toBeUndefined();
  });

  it("have an address only from the configured header, its last entry", () => {
    const r = new Request("http://x/", { headers: { "x-forwarded-for": "6.6.6.6, 1.2.3.4", "cf-connecting-ip": "9.9.9.9" } });
    expect(clientAddress(r, {})).toBeUndefined();
    expect(clientAddress(r, { ROOTSTOCK_CLIENT_IP_HEADER: "x-forwarded-for" })).toBe("1.2.3.4");
    expect(clientAddress(r, { ROOTSTOCK_CLIENT_IP_HEADER: "x-real-ip" })).toBeUndefined();
    // The address as given, for the audit log: a client's own cf-connecting-ip is not trusted elsewhere.
    expect(clientIp(new Request("http://x/", { headers: { "x-real-ip": "2001:db8::1" } }), { ROOTSTOCK_CLIENT_IP_HEADER: "x-real-ip" })).toBe("2001:db8::1");
    expect(clientIp(r, {})).toBeUndefined();
  });

  it("count IPv6 addresses by their /64", () => {
    expect(addressKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:DB8:1:2::9")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressKey("[2001:db8:1:2::1]")).toBe("2001:db8:1:2::/64");
    expect(addressKey("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(addressKey("10.0.0.1")).toBe("10.0.0.1");
  });
});

describe("limits", () => {
  it("take overrides from ROOTSTOCK_RATE_LIMITS", () => {
    expect(rateLimits(undefined)).toEqual(DEFAULT_RATE_LIMITS);
    const l = rateLimits('{"app":{"rate":5,"burst":10}}');
    expect(l.app).toEqual({ rate: 5, burst: 10 });
    expect(l.caller).toEqual(DEFAULT_RATE_LIMITS.caller);
    expect(() => rateLimits('{"apps":{"rate":5,"burst":10}}')).toThrow(/unknown limit apps/);
    expect(() => rateLimits('{"app":{"rate":0,"burst":10}}')).toThrow(/positive rate/);
    expect(() => rateLimits("nope")).toThrow(/not JSON/);
  });
});

describe("an app's own limits", () => {
  const env = { ROOTSTOCK_RATE_LIMITS: '{"app":{"rate":100,"burst":200},"ceiling":{"app":{"rate":500,"burst":1000}}}' };

  it("apply where the app has them, within its ceiling", () => {
    expect(appLimits(env, undefined).app).toEqual({ rate: 100, burst: 200 });
    expect(appLimits(env, { overrides: { app: { rate: 300, burst: 600 } } }).app).toEqual({ rate: 300, burst: 600 });
    // A ceiling lowered after the limits were set still bounds them.
    expect(appLimits(env, { overrides: { app: { rate: 300, burst: 600 } }, ceiling: { app: { rate: 200, burst: 400 } } }).app).toEqual({ rate: 200, burst: 400 });
    expect(appLimits(env, { overrides: { app: { rate: 10, burst: 20 } } }).caller).toEqual(DEFAULT_RATE_LIMITS.caller);
  });

  it("have a ceiling: ROOTSTOCK_RATE_LIMITS's, else the limits themselves, unless the operator set one for the app", () => {
    expect(describeAppLimits(env, "a.b", undefined)).toMatchObject({ appId: "a.b", overrides: {}, ceiling: { app: { ratePerSecond: 500, burst: 1000 }, caller: { ratePerSecond: 50, burst: 100 } } });
    expect(describeAppLimits(env, "a.b", { ceiling: { app: { rate: 2000, burst: 4000 } } }).ceiling.app).toEqual({ ratePerSecond: 2000, burst: 4000 });
    expect(() => checkWithinCeiling(env, undefined, { app: { rate: 600, burst: 100 } })).toThrow(expect.objectContaining({ code: "E_INVALID_REQUEST", detail: { name: "app", limit: { ratePerSecond: 600, burst: 100 }, ceiling: { ratePerSecond: 500, burst: 1000 } } }));
    expect(() => checkWithinCeiling(env, undefined, { caller: { rate: 51, burst: 100 } })).toThrow(/above the app's ceiling/);
    expect(() => checkWithinCeiling(env, { ceiling: { app: { rate: 2000, burst: 4000 } } }, { app: { rate: 600, burst: 1200 } })).not.toThrow();
  });

  it("are checked: only the four app limits, each with a positive ratePerSecond and burst", () => {
    expect(parseAppLimitSettings({ anonymous: { ratePerSecond: 1, burst: 2 } })).toEqual({ anonymous: { rate: 1, burst: 2 } });
    expect(() => parseAppLimitSettings({ token: { ratePerSecond: 1, burst: 2 } })).toThrow(/unknown limit token/);
    expect(() => parseAppLimitSettings({ app: { ratePerSecond: -1, burst: 2 } })).toThrow(/positive ratePerSecond/);
    expect(() => parseAppLimitSettings({ app: { rate: 1, burst: 2 } })).toThrow(/positive ratePerSecond/);
    expect(() => parseAppLimitSettings([])).toThrow(/object/);
    expect(() => rateLimits('{"ceiling":{"admin":{"rate":1,"burst":1}}}')).toThrow(/ceiling: unknown limit admin/);
  });

  it("are what the limiter counts", async () => {
    const limiter = createLimiter({});
    const t = "own-" + Math.random().toString(36).slice(2);
    const own = { overrides: { app: { rate: 1, burst: 2 } } };
    await limiter.app(t, "a.b", { kind: "host" }, undefined, own);
    await limiter.app(t, "a.b", { kind: "host" }, undefined, own);
    await expect(limiter.app(t, "a.b", { kind: "host" }, undefined, own)).rejects.toMatchObject({ code: "E_RATE_LIMITED", detail: { limit: "app" } });
  });
});

describe("limiter", () => {
  async function code(p: Promise<void>): Promise<{ limit?: unknown; retryAfter?: unknown } | undefined> {
    try {
      await p;
      return undefined;
    } catch (e) {
      expect(e).toBeInstanceOf(RootstockError);
      expect((e as RootstockError).code).toBe("E_RATE_LIMITED");
      return (e as RootstockError).detail;
    }
  }

  it("limits one caller before the app, so that others still get through", async () => {
    const limiter = createLimiter({ ROOTSTOCK_RATE_LIMITS: '{"caller":{"rate":1,"burst":3},"app":{"rate":1,"burst":5}}' });
    const t = "limiter-" + Math.random().toString(36).slice(2);
    for (let i = 0; i < 3; i++) expect(await code(limiter.app(t, "a.b", { kind: "client", userId: "flood" }))).toBeUndefined();
    expect(await code(limiter.app(t, "a.b", { kind: "client", userId: "flood" }))).toMatchObject({ limit: "caller", retryAfter: 1 });
    expect(await code(limiter.app(t, "a.b", { kind: "client", userId: "calm" }))).toBeUndefined();
    expect(await code(limiter.app(t, "a.b", { kind: "host" }))).toBeUndefined();
    expect(await code(limiter.app(t, "a.b", { kind: "host" }))).toMatchObject({ limit: "app" });
  });

  it("gives anonymous requests their own totals", async () => {
    const limiter = createLimiter({ ROOTSTOCK_RATE_LIMITS: '{"anonymous":{"rate":1,"burst":2},"anonymousCaller":{"rate":1,"burst":1}}' });
    const t = "limiter-" + Math.random().toString(36).slice(2);
    expect(await code(limiter.app(t, "a.b", { kind: "anonymous" }, "1.1.1.1"))).toBeUndefined();
    expect(await code(limiter.app(t, "a.b", { kind: "anonymous" }, "1.1.1.1"))).toMatchObject({ limit: "anonymousCaller" });
    expect(await code(limiter.app(t, "a.b", { kind: "anonymous" }, "2.2.2.2"))).toBeUndefined();
    expect(await code(limiter.app(t, "a.b", { kind: "anonymous" }, "3.3.3.3"))).toMatchObject({ limit: "anonymous" });
    expect(await code(limiter.app(t, "a.b", { kind: "client", userId: "u" }))).toBeUndefined();
  });

  it("limits token exchange and the admin API per tenant", async () => {
    const limiter = createLimiter({ ROOTSTOCK_RATE_LIMITS: '{"token":{"rate":1,"burst":1},"admin":{"rate":1,"burst":1}}' });
    const t = "limiter-" + Math.random().toString(36).slice(2);
    expect(await code(limiter.token(t))).toBeUndefined();
    expect(await code(limiter.token(t))).toMatchObject({ limit: "token" });
    expect(await code(limiter.admin(t))).toBeUndefined();
    expect(await code(limiter.admin(t))).toMatchObject({ limit: "admin" });
    expect(await code(limiter.token(t + "x"))).toBeUndefined();
  });

  it("counts only wrong credentials as failures, not missing, expired or revoked ones", () => {
    const sent = new Request("http://x/", { headers: { authorization: "Bearer x" } });
    const none = new Request("http://x/", { method: "OPTIONS" });
    expect(countsAsFailure(sent, new RootstockError("E_TOKEN_INVALID", "signature does not verify"))).toBe(true);
    expect(countsAsFailure(sent, new RootstockError("E_UNAUTHENTICATED", "unknown admin key"))).toBe(true);
    expect(countsAsFailure(none, new RootstockError("E_UNAUTHENTICATED", "credentials are required"))).toBe(false);
    expect(countsAsFailure(sent, new RootstockError("E_TOKEN_INVALID", "expired", { reason: "expired" }))).toBe(false);
    expect(countsAsFailure(sent, new RootstockError("E_TOKEN_INVALID", "revoked", { reason: "revoked" }))).toBe(false);
    expect(countsAsFailure(sent, new RootstockError("E_FORBIDDEN", "no scope"))).toBe(false);
  });

  it("refuses an address after repeated failures, and only that address", () => {
    const limiter = createLimiter({ ROOTSTOCK_RATE_LIMITS: '{"failure":{"rate":1,"burst":2}}' });
    const a = "5.5.5." + Math.floor(Math.random() * 250);
    limiter.checkFailures(a);
    limiter.failed(a);
    limiter.failed(a);
    expect(() => limiter.checkFailures(a)).toThrow(/failed authentications/);
    limiter.checkFailures("6.6.6.6");
    limiter.failed(undefined);
    limiter.checkFailures(undefined);
  });

  it("sets Retry-After on the error response", () => {
    const res = new RootstockError("E_RATE_LIMITED", "slow down", { limit: "app", retryAfter: 3 }).toResponse("r");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3");
  });
});
