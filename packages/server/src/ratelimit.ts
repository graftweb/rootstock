/*
 * Rate limits: token buckets of two kinds.
 *
 * - Totals (all requests to an app, its requests without credentials, a tenant's token exchanges
 *   and admin calls) are global. A RateLimitObject per app or tenant holds their buckets, and each
 *   isolate leases a few tokens at a time, so most requests take a token without a round trip.
 *   Leased tokens are taken from the bucket when leased, so a total is never exceeded; a lease left
 *   unused after LEASE_MS is dropped, which can only admit fewer requests.
 * - Per caller (a user, an app, a client address) and per address for failed authentications: in
 *   the isolate. Callers are many and short-lived, and a global count would cost a round trip per
 *   request; their buckets share an app's capacity fairly, while the app's total is the bound. On
 *   workerd the platform runs in one isolate, so they are exact there too.
 */
import { RootstockError, type AppRateLimitName, type AppRateLimits, type Principal, type RateLimit as PublicRateLimit } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "./env.js";
import { hasObjects, objectStub } from "./objects.js";
import type { RateLimitObject } from "./ratelimit-object.js";

export interface RateLimit {
  /** Tokens added per second. */
  rate: number;
  /** Bucket size. */
  burst: number;
}

/** Some of an app's limits, as stored and counted (the API calls rate ratePerSecond). */
export type AppLimitSettings = Partial<Record<AppRateLimitName, RateLimit>>;

export interface RateLimits {
  /** Every request to an app, whoever calls it. Global. */
  app: RateLimit;
  /** Requests without credentials to an app (its public paths). Global. */
  anonymous: RateLimit;
  /** One caller of an app: a user, an app, or the address of a client without a user. Per isolate. */
  caller: RateLimit;
  /** One client address on an app's public paths. Per isolate. */
  anonymousCaller: RateLimit;
  /** Token exchanges of a tenant (POST /v1/token). Global. */
  token: RateLimit;
  /** Admin API requests of a tenant. Global. */
  admin: RateLimit;
  /** Failed authentications from one client address, on any path. Per isolate. */
  failure: RateLimit;
  /** Audit entries an app writes (env.RS.audit). Global. */
  audit: RateLimit;
  /** Audit entries an app writes for one caller of it: a user, or the app itself. Per isolate. */
  auditCaller: RateLimit;
}

export const DEFAULT_RATE_LIMITS: RateLimits = {
  app: { rate: 100, burst: 200 },
  anonymous: { rate: 20, burst: 40 },
  caller: { rate: 50, burst: 100 },
  anonymousCaller: { rate: 5, burst: 10 },
  token: { rate: 100, burst: 200 },
  admin: { rate: 50, burst: 100 },
  failure: { rate: 1, burst: 20 },
  audit: { rate: 20, burst: 100 },
  auditCaller: { rate: 2, burst: 20 },
};

const MESSAGES: Record<keyof RateLimits, string> = {
  app: "too many requests for this app",
  anonymous: "too many requests without credentials for this app",
  caller: "too many requests from this caller for this app",
  anonymousCaller: "too many requests from this address for this app",
  token: "too many token exchanges for this tenant",
  admin: "too many admin API requests for this tenant",
  failure: "too many failed authentications from this address",
  audit: "too many audit entries from this app",
  auditCaller: "too many audit entries from this app for this caller",
};

/** The limits an app's administrator can set (PUT /v1/apps/{appId}/rate-limits), up to a ceiling. */
export const APP_RATE_LIMITS: readonly AppRateLimitName[] = ["app", "anonymous", "caller", "anonymousCaller"];

/** An app's own limits and the operator's ceiling for it, as RegistryObject stores them. */
export interface StoredAppRateLimits {
  overrides?: AppLimitSettings;
  ceiling?: AppLimitSettings;
}

let parsed: { text: string | undefined; limits: RateLimits; ceiling: Record<AppRateLimitName, RateLimit> } | undefined;

/**
 * ROOTSTOCK_RATE_LIMITS (JSON: { "<name>": { rate, burst }, "ceiling": { "<app limit>": { rate, burst } } }):
 * the limits, and how far an app's administrator may raise the app's own (by default, to the limits themselves).
 */
function parseRateLimits(text: string | undefined): NonNullable<typeof parsed> {
  if (parsed && parsed.text === text) return parsed;
  const limits = { ...DEFAULT_RATE_LIMITS };
  let ceiling: AppLimitSettings = {};
  if (text !== undefined && text.trim() !== "") {
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw invalidLimits("it is not JSON");
    }
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw invalidLimits("it is not an object");
    for (const [name, limit] of Object.entries(v)) {
      if (name === "ceiling") continue;
      if (!(name in DEFAULT_RATE_LIMITS)) throw invalidLimits("unknown limit " + name);
      const problem = checkLimit(limit);
      if (problem) throw invalidLimits(name + " " + problem);
      limits[name as keyof RateLimits] = limit as RateLimit;
    }
    if ("ceiling" in v) {
      const c = appLimitSettings((v as { ceiling: unknown }).ceiling);
      if (typeof c === "string") throw invalidLimits("ceiling: " + c);
      ceiling = c;
    }
  }
  const full = Object.fromEntries(APP_RATE_LIMITS.map((name) => [name, ceiling[name] ?? limits[name]])) as Record<AppRateLimitName, RateLimit>;
  parsed = { text, limits, ceiling: full };
  return parsed;
}

/** The limits, with the overrides of ROOTSTOCK_RATE_LIMITS. */
export function rateLimits(text: string | undefined): RateLimits {
  return parseRateLimits(text).limits;
}

function checkLimit(limit: unknown, rateKey: "rate" | "ratePerSecond" = "rate"): string | undefined {
  const { [rateKey]: rate, burst } = (limit ?? {}) as Record<string, unknown>;
  if (typeof rate !== "number" || !(rate > 0) || !Number.isFinite(rate) || typeof burst !== "number" || !(burst >= 1) || !Number.isFinite(burst)) {
    return "needs a positive " + rateKey + " and a burst of at least 1";
  }
  return undefined;
}

/** { "<app limit>": { <rateKey>, burst } }, or what is wrong with it. */
function appLimitSettings(v: unknown, rateKey: "rate" | "ratePerSecond" = "rate"): AppLimitSettings | string {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return "it must be an object of limits";
  const out: AppLimitSettings = {};
  for (const [name, limit] of Object.entries(v)) {
    if (!APP_RATE_LIMITS.includes(name as AppRateLimitName)) return "unknown limit " + name + " (one of " + APP_RATE_LIMITS.join(", ") + ")";
    const problem = checkLimit(limit, rateKey);
    if (problem) return name + " " + problem;
    const l = limit as Record<string, number>;
    out[name as AppRateLimitName] = { rate: l[rateKey]!, burst: l.burst! };
  }
  return out;
}

const toPublic = (l: RateLimit): PublicRateLimit => ({ ratePerSecond: l.rate, burst: l.burst });
const allToPublic = (all: Partial<Record<AppRateLimitName, RateLimit>>) =>
  Object.fromEntries(Object.entries(all).map(([name, l]) => [name, toPublic(l)]));

function invalidLimits(why: string): RootstockError {
  return new RootstockError("E_INTERNAL", "ROOTSTOCK_RATE_LIMITS is invalid: " + why);
}

/** A request body of app limits (AppRateLimitSettings); E_REQUEST_INVALID when it is not one. */
export function parseAppLimitSettings(v: unknown): AppLimitSettings {
  const out = appLimitSettings(v, "ratePerSecond");
  if (typeof out === "string") throw new RootstockError("E_REQUEST_INVALID", out);
  return out;
}

/** The app's ceiling: the operator's for it, else ROOTSTOCK_RATE_LIMITS's. */
function ceilingOf(env: Pick<PlatformEnv, "ROOTSTOCK_RATE_LIMITS">, stored: StoredAppRateLimits | undefined): Record<AppRateLimitName, RateLimit> {
  const platform = parseRateLimits(env.ROOTSTOCK_RATE_LIMITS).ceiling;
  return Object.fromEntries(APP_RATE_LIMITS.map((name) => [name, stored?.ceiling?.[name] ?? platform[name]])) as Record<AppRateLimitName, RateLimit>;
}

const within = (limit: RateLimit, ceiling: RateLimit): RateLimit => ({ rate: Math.min(limit.rate, ceiling.rate), burst: Math.min(limit.burst, ceiling.burst) });

/** What applies to an app: its own limits, never above its ceiling (which can have been lowered since), or the platform's. */
export function appLimits(env: Pick<PlatformEnv, "ROOTSTOCK_RATE_LIMITS">, stored: StoredAppRateLimits | undefined): Record<AppRateLimitName, RateLimit> {
  const limits = rateLimits(env.ROOTSTOCK_RATE_LIMITS);
  const ceiling = ceilingOf(env, stored);
  return Object.fromEntries(APP_RATE_LIMITS.map((name) => {
    const own = stored?.overrides?.[name];
    return [name, own ? within(own, ceiling[name]) : limits[name]];
  })) as Record<AppRateLimitName, RateLimit>;
}

/** GET /v1/apps/{appId}/rate-limits. */
export function describeAppLimits(env: Pick<PlatformEnv, "ROOTSTOCK_RATE_LIMITS">, appId: string, stored: StoredAppRateLimits | undefined): AppRateLimits {
  return {
    appId,
    limits: allToPublic(appLimits(env, stored)) as AppRateLimits["limits"],
    overrides: allToPublic(stored?.overrides ?? {}),
    ceiling: allToPublic(ceilingOf(env, stored)) as AppRateLimits["ceiling"],
  };
}

/** An administrator's limits must stay within the app's ceiling: E_REQUEST_INVALID otherwise. */
export function checkWithinCeiling(env: Pick<PlatformEnv, "ROOTSTOCK_RATE_LIMITS">, stored: StoredAppRateLimits | undefined, settings: AppLimitSettings): void {
  const ceiling = ceilingOf(env, stored);
  for (const name of APP_RATE_LIMITS) {
    const limit = settings[name];
    if (limit && (limit.rate > ceiling[name].rate || limit.burst > ceiling[name].burst)) {
      throw new RootstockError("E_REQUEST_INVALID", name + " is above the app's ceiling", { name, limit: toPublic(limit), ceiling: toPublic(ceiling[name]) });
    }
  }
}

export function rateLimited(limit: keyof RateLimits, waitMs: number): RootstockError {
  return new RootstockError("E_RATE_LIMITED", MESSAGES[limit], { limit, retryAfter: Math.max(1, Math.ceil(waitMs / 1000)) });
}

// ---- token buckets ----

interface Bucket {
  tokens: number;
  at: number;
}

const MAX_BUCKETS = 10_000;

/** Token buckets by key, least recently used dropped first (a new bucket starts full). */
export class Buckets {
  private readonly map = new Map<string, Bucket>();

  constructor(private readonly max = MAX_BUCKETS) {}

  private bucket(key: string, limit: RateLimit, now: number): Bucket {
    let b = this.map.get(key);
    if (b) this.map.delete(key);
    else {
      if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value!);
      b = { tokens: limit.burst, at: now };
    }
    this.map.set(key, b);
    b.tokens = Math.min(limit.burst, b.tokens + (Math.max(0, now - b.at) / 1000) * limit.rate);
    b.at = Math.max(b.at, now);
    return b;
  }

  /** Take up to `want` whole tokens: how many were taken, and when none, the wait for one in ms. */
  take(key: string, limit: RateLimit, want = 1, now = Date.now()): { granted: number; waitMs: number } {
    const b = this.bucket(key, limit, now);
    const granted = Math.min(want, Math.floor(b.tokens));
    if (granted >= 1) {
      b.tokens -= granted;
      return { granted, waitMs: 0 };
    }
    return { granted: 0, waitMs: Math.ceil(((1 - b.tokens) / limit.rate) * 1000) };
  }

  /** The wait in ms before a token is available, without taking one. */
  peek(key: string, limit: RateLimit, now = Date.now()): number {
    const b = this.map.get(key);
    if (!b) return 0;
    const tokens = Math.min(limit.burst, b.tokens + (Math.max(0, now - b.at) / 1000) * limit.rate);
    return tokens >= 1 ? 0 : Math.ceil(((1 - tokens) / limit.rate) * 1000);
  }
}

// ---- leases of global buckets ----

/** Where leases come from: the RateLimitObject named `object`. */
export interface LeaseSource {
  take(object: string, key: string, limit: RateLimit, want: number): Promise<{ granted: number; waitMs: number }>;
}

/** How long leased tokens stay usable in an isolate. */
export const LEASE_MS = 1000;
/** A lease is this share of a second's tokens, at least one. */
const LEASE_SHARE = 0.05;

export function leaseSize(limit: RateLimit): number {
  return Math.max(1, Math.min(Math.floor(limit.burst), Math.floor(limit.rate * LEASE_SHARE)));
}

interface Lease {
  tokens: number;
  until: number;
  /** The object refused: no request is sent to it again before this time. */
  blockedUntil: number;
}

export class Leases {
  private readonly map = new Map<string, Lease>();
  /** Counts in the isolate when there is no source, or it cannot be reached. */
  private readonly local = new Buckets();
  /** Lease fetches in flight: concurrent takers wait for one instead of each draining the global bucket. */
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Take one token of a global bucket; resolves to 0, or the wait in ms. */
  async take(source: LeaseSource | undefined, object: string, key: string, limit: RateLimit): Promise<number> {
    // A changed limit (an app's own) starts a new lease: tokens leased under the old one are not used.
    const id = object + " " + key + " " + limit.rate + "/" + limit.burst;
    const now = this.now();
    const lease = this.map.get(id);
    if (lease && lease.blockedUntil > now) return lease.blockedUntil - now;
    if (lease && lease.until > now && lease.tokens >= 1) {
      lease.tokens -= 1;
      return 0;
    }
    const local = () => {
      const r = this.local.take(id, limit, 1, now);
      return r.granted ? 0 : r.waitMs;
    };
    if (!source) return local();
    const inflight = this.pending.get(id);
    if (inflight) {
      await inflight;
      return this.take(source, object, key, limit);
    }
    let done!: () => void;
    this.pending.set(id, new Promise<void>((resolve) => (done = resolve)));
    try {
      let r: { granted: number; waitMs: number };
      try {
        r = await source.take(object, key, limit, leaseSize(limit));
      } catch {
        // The object is unreachable: bound requests in the isolate rather than refuse them all.
        return local();
      }
      const at = this.now();
      if (r.granted < 1) {
        this.set(id, { tokens: 0, until: 0, blockedUntil: at + r.waitMs });
        return r.waitMs;
      }
      const current = this.map.get(id);
      const kept = current && current.until > at ? current.tokens : 0;
      this.set(id, { tokens: kept + r.granted - 1, until: at + LEASE_MS, blockedUntil: 0 });
      return 0;
    } finally {
      this.pending.delete(id);
      done();
    }
  }

  private set(id: string, lease: Lease): void {
    this.map.delete(id);
    if (this.map.size >= MAX_BUCKETS) this.map.delete(this.map.keys().next().value!);
    this.map.set(id, lease);
  }
}

// ---- the platform's limiter ----

/** Who counts as one caller of an app; undefined: only the app's totals apply. */
export function callerKey(principal: Pick<Principal, "kind" | "userId" | "appId">, address: string | undefined): string | undefined {
  switch (principal.kind) {
    case "host":
      // The tenant's administrator.
      return undefined;
    case "app":
      return "app:" + principal.appId;
    case "user-delegated":
    case "client":
      if (principal.userId !== undefined) return "user:" + principal.userId;
      return address !== undefined ? "address:" + address : undefined;
    case "anonymous":
      return address !== undefined ? "address:" + address : undefined;
  }
}

/**
 * The client's address from the header ROOTSTOCK_CLIENT_IP_HEADER names (Cloudflare:
 * cf-connecting-ip; behind a reverse proxy, the header it sets). Only that header is trusted, and
 * of a list its last entry, the one the nearest proxy added. IPv6 addresses count by their /64.
 */
export function clientAddress(request: Request, env: Pick<PlatformEnv, "ROOTSTOCK_CLIENT_IP_HEADER">): string | undefined {
  const ip = clientIp(request, env);
  return ip ? addressKey(ip) : undefined;
}

/** The client's address as the header ROOTSTOCK_CLIENT_IP_HEADER names gives it (its last entry); undefined without one. */
export function clientIp(request: Request, env: Pick<PlatformEnv, "ROOTSTOCK_CLIENT_IP_HEADER">): string | undefined {
  const name = env.ROOTSTOCK_CLIENT_IP_HEADER;
  if (!name) return undefined;
  return request.headers.get(name)?.split(",").at(-1)?.trim() || undefined;
}

export function addressKey(address: string): string {
  const ip = address.replace(/^\[|\](:\d+)?$/g, "").replace(/%.*$/, "").toLowerCase();
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return mapped[1]!;
  const [head, tail] = ip.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  const prefix = groups.slice(0, 4).map((g) => parseInt(g, 16));
  if (prefix.length < 4 || prefix.some((g) => !(g >= 0 && g <= 0xffff))) return ip;
  return prefix.map((g) => g.toString(16)).join(":") + "::/64";
}

/**
 * Rejections that do not count as failed authentications: the credential checked out but its time is over.
 * Its signature is verified before either, so they cannot be used to guess.
 */
const SPENT = new Set(["expired", "revoked"]);

/**
 * Whether an authentication error counts against the client's address: a credential was sent and was
 * wrong. A request without one (a link, a CORS preflight) and a token that expired or was revoked do not.
 */
export function countsAsFailure(request: Request, e: RootstockError): boolean {
  if (e.status !== 401 || !request.headers.has("authorization")) return false;
  const reason = e.detail?.reason;
  return !(typeof reason === "string" && SPENT.has(reason));
}

const callers = new Buckets();
const failures = new Buckets();
const auditors = new Buckets();
const leases = new Leases();

export interface Limiter {
  /** A request to an app: its caller's bucket, then the app's totals. Throws E_RATE_LIMITED. */
  app(tenantId: string, appId: string, principal: Pick<Principal, "kind" | "userId" | "appId">, address?: string, own?: StoredAppRateLimits): Promise<void>;
  /** A token exchange of a tenant, once its assertion is verified. */
  token(tenantId: string): Promise<void>;
  /** An admin API request of a tenant, once its credentials are verified. */
  admin(tenantId: string): Promise<void>;
  /** Before authenticating: refuses an address with too many recent failures. */
  checkFailures(address: string | undefined): void;
  /** An authentication from this address failed. */
  failed(address: string | undefined): void;
  /** An audit entry an app writes: for the caller it serves, then the app's total. */
  audit(tenantId: string, appId: string, principal: Pick<Principal, "kind" | "userId" | "appId">): Promise<void>;
}

export function createLimiter(env: Pick<PlatformEnv, "RATELIMIT" | "ROOTSTOCK_RATE_LIMITS" | "ROOTSTOCK_OBJECTS">): Limiter {
  const limits = rateLimits(env.ROOTSTOCK_RATE_LIMITS);
  const source: LeaseSource | undefined = hasObjects(env, "RATELIMIT")
    ? { take: (object, key, limit, want) => objectStub<RateLimitObject>(env as PlatformEnv, "RATELIMIT", object).take(key, limit, want) }
    : undefined;
  const total = async (object: string, name: keyof RateLimits, limit = limits[name]) => {
    const wait = await leases.take(source, object, name, limit);
    if (wait > 0) throw rateLimited(name, wait);
  };
  return {
    async app(tenantId, appId, principal, address, own) {
      const l = own?.overrides ? appLimits(env, own) : limits;
      const anonymous = principal.kind === "anonymous";
      const caller = callerKey(principal, address);
      if (caller !== undefined) {
        const name = anonymous ? "anonymousCaller" : "caller";
        const r = callers.take(tenantId + "/" + appId + " " + caller, l[name]);
        if (!r.granted) throw rateLimited(name, r.waitMs);
      }
      const object = "app:" + tenantId + ":" + appId;
      if (anonymous) await total(object, "anonymous", l.anonymous);
      await total(object, "app", l.app);
    },
    token: (tenantId) => total("tenant:" + tenantId, "token"),
    admin: (tenantId) => total("tenant:" + tenantId, "admin"),
    checkFailures(address) {
      if (address === undefined) return;
      const wait = failures.peek(address, limits.failure);
      if (wait > 0) throw rateLimited("failure", wait);
    },
    failed(address) {
      if (address !== undefined) failures.take(address, limits.failure);
    },
    async audit(tenantId, appId, principal) {
      // A client without a user is counted with the app: the platform has no address for it here.
      const r = auditors.take(tenantId + "/" + appId + " " + (callerKey(principal, undefined) ?? "app:" + appId), limits.auditCaller);
      if (!r.granted) throw rateLimited("auditCaller", r.waitMs);
      await total("audit:" + tenantId + ":" + appId, "audit");
    },
  };
}
