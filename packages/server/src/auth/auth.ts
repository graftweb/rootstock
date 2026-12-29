/*
 * The auth module: verifies host assertions and admin credentials, issues and verifies Rootstock
 * tokens, and computes every principal. See docs/design §4.
 */
import {
  REQUEST_ID_HEADER,
  RootstockError,
  authorizationError,
  decodeJwt,
  isAppId,
  isJwt,
  signJwt,
  verifyJwtSignature,
  JWT_TOKEN_TYPE,
  TENANT_ID_PATTERN,
  TOKEN_EXCHANGE_GRANT,
} from "@graftweb/rootstock-protocol";
import type { AccessTokenClaims, AppGrant, DecodedJwt, Permission, Principal, RootstockManifest, ScopePrincipal, Tenant, TenantLocation } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { objectStub } from "../objects.js";
import type { AdminIdentity, Auth, AuthDeps, DeployGrants, InfraGrant, Target } from "../internal.js";
import { createLimiter } from "../ratelimit.js";
import { outboundFetch } from "../outbound.js";
import { retryRead } from "../retry.js";
import { handleApi, parseGrantInput } from "./api.js";
import { cacheWindow, ContextCache, IssuerCache } from "./cache.js";
import { TenantKeys } from "./jwks.js";
import { KeyRing } from "./keys.js";
import { authRequests, ceilingRoles, denialOf, effectiveAppScopes, effectiveHostScopes, expandCeiling, intersectCeilings, normalizeCeiling, permissionsToCeiling, publicPrefixFor } from "./scopes.js";
import type { Effective } from "./scopes.js";
import type { AuthMethod, RemoteAuthState, StoredConsent, TenantContext } from "./store.js";

/** Longest a host assertion or admin JWT may live (exp - iat), seconds. */
export const MAX_ASSERTION_SECONDS = 300;
/** Clock skew tolerated on iat and exp, seconds. */
export const CLOCK_SKEW_SECONDS = 60;
/** Most app ids an app-to-app request may have gone through. */
export const MAX_CHAIN = 4;
/** Name of the platform's auth object (tenant ids cannot contain "_"). */
export const PLATFORM_OBJECT = "__platform";
/**
 * Longest scope an assertion, an exchange's narrowing or a named ceiling may have, UTF-8 bytes. Every
 * request carries the token, and a token is about 4/3 of its scope plus 450 bytes (some 22 KB at the
 * limit): name a ceiling with "role:<name>" to keep tokens small.
 */
export const MAX_SCOPE_BYTES = 16 * 1024;
/** Most named ceilings ("role:<name>") one assertion may refer to. */
export const MAX_CEILING_REFS = 32;
/** Most named ceilings a tenant may define. */
export const MAX_NAMED_CEILINGS = 1000;
/** Bounds on TenantAuthPolicy.accessTokenTtlSeconds, seconds. */
export const TOKEN_TTL_MIN = 30;
export const TOKEN_TTL_MAX = 3600;

export interface AuthBackend {
  tenant(tenantId: string): RemoteAuthState;
  platform(): RemoteAuthState;
}

export interface AuthOptions extends AuthDeps {
  backend?: AuthBackend;
  now?: () => number;
  fetch?: typeof fetch;
  /** How long a tenant context is reused, milliseconds. Default ROOTSTOCK_AUTH_CACHE_MS, or 2000. */
  cacheMs?: number;
}

/** AuthState methods that do not change what context() returns; every other call drops cached contexts. */
const READS = new Set<AuthMethod>(["context", "getTenant", "getPolicy", "getHostScopes", "getHostApi", "getGrant", "getConsent", "getRevokedBefore", "getAppRevokedBefore", "getCeilingChangedAt", "useJti", "tenantByIssuer", "signingKeys", "getCeiling", "listCeilings"]);

/** The backend, telling `written` about every write to a tenant's state once it is done. */
function watchWrites(backend: AuthBackend, written: (tenantId: string) => void): AuthBackend {
  return {
    platform: () => backend.platform(),
    tenant(tenantId) {
      const state = backend.tenant(tenantId);
      return new Proxy(state, {
        get(target, method: string) {
          const fn = target[method as AuthMethod] as (...args: unknown[]) => Promise<unknown>;
          if (READS.has(method as AuthMethod)) return fn;
          return (...args: unknown[]) => fn.apply(target, args).finally(() => written(tenantId));
        },
      });
    },
  };
}

/** The AuthObject stubs of env.AUTH, as an AuthBackend. Reads are tried once more after a transient failure. */
export function durableBackend(env: PlatformEnv): AuthBackend {
  type Stub = { run(method: string, args: unknown[]): Promise<unknown> };
  const stub = (name: string): RemoteAuthState => {
    const s = objectStub(env, "AUTH", name) as unknown as Stub;
    return new Proxy({} as RemoteAuthState, {
      get: (_t, method: string) => (...args: unknown[]) => {
        // useJti records the jti: tried again, an assertion whose first try went through would be refused.
        if (!READS.has(method as AuthMethod) || method === "useJti") return s.run(method, args);
        let first = true;
        return retryRead(() => {
          const target = first ? s : (objectStub(env, "AUTH", name) as unknown as Stub);
          first = false;
          return target.run(method, args);
        });
      },
    });
  };
  return { tenant: (id) => stub(id), platform: () => stub(PLATFORM_OBJECT) };
}

/** "key:expiry" at the end of a ROOTSTOCK_ADMIN_KEYS pair: the key, then an ISO 8601 date or date-time. */
const STATIC_KEY_EXPIRY = /^(.*):(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?)$/;

// Isolate-wide caches, so that every createAuth in an isolate shares keys and JWKS.
const rings = new Map<string, KeyRing>();
const tenantKeyCaches = new Map<string, TenantKeys>();
const contextCaches = new Map<string, ContextCache>();
const issuerCaches = new Map<string, IssuerCache>();

/** The tenants ROOTSTOCK_ADMIN_KEYS names. */
function staticTenantIds(env: Pick<PlatformEnv, "ROOTSTOCK_ADMIN_KEYS">): string[] {
  return (env.ROOTSTOCK_ADMIN_KEYS ?? "").split(",").flatMap((pair) => {
    const i = pair.indexOf(":");
    return i > 0 ? [pair.slice(0, i).trim()] : [];
  });
}

export function createAuth(env: PlatformEnv, deps: AuthOptions = {}): Auth {
  return new AuthImpl(env, deps);
}

export function bearer(request: Request): string | undefined {
  const h = request.headers.get("authorization");
  const m = h ? /^Bearer\s+(\S+)\s*$/i.exec(h) : null;
  return m?.[1];
}

export function requestIdOf(request: Request): string {
  return request.headers.get(REQUEST_ID_HEADER) ?? crypto.randomUUID();
}

/** Constant-time string equality. */
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function isAccessToken(token: string): boolean {
  if (!isJwt(token)) return false;
  try {
    return decodeJwt(token).header.typ === "at+jwt";
  } catch {
    return false;
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

function audienceIncludes(aud: unknown, accepted: string[]): boolean {
  return typeof aud === "string" ? accepted.includes(aud) : Array.isArray(aud) && aud.some((a) => typeof a === "string" && accepted.includes(a));
}

/**
 * The error when nothing is left of a target app's scopes; `via`: the app the request comes through,
 * the user, and the kind of caller (user, anonymous client, or an app as itself).
 */
function scopeError(e: Effective, target: string, via: { appId?: string; userId?: string; who: "user" | "anonymous" | "app" }): RootstockError {
  const what = `app:${target}`;
  // Nothing was taken away: the target offers this kind of caller no scope (perhaps none at all).
  const denial = denialOf(e.denied) ?? { reason: "principal" as const, scopes: e.notOffered };
  const permissions = denial.scopes.map((s) => `app:${target}:${s}`);
  const denied = {
    permissions,
    ...(via.appId !== undefined ? { appId: via.appId } : {}),
    ...(via.userId !== undefined ? { userId: via.userId } : {}),
    reason: denial.reason,
    ...(denial.reason === "principal" ? { principal: via.who } : {}),
  };
  if (denial.reason === "principal") {
    const offered = permissions.length > 0 ? ` (it declares ${denial.scopes.join(", ")} for other kinds of caller)` : "";
    return authorizationError(`${what} declares no scope for ${via.who === "app" ? "an app acting as itself" : via.who === "anonymous" ? "anonymous clients" : "users"}${offered}`, denied);
  }
  if (denial.reason === "grant") return authorizationError(`${what}: the grant of ${via.appId ?? "the source app"} does not include ${denial.scopes.join(", ")}`, denied, { notGranted: denial.scopes });
  if (denial.reason === "consent") return authorizationError(`${what}: the user has not consented to ${permissions.join(", ")} for ${via.appId ?? "the source app"}`, denied);
  return authorizationError(`${what}: no scope of the target is allowed`, denied);
}

/** Whether something of the context's user from `at` (epoch ms) is void: revoked for the user, or for one of `apps`. */
function revoked(ctx: TenantContext, apps: (string | undefined)[], at: number): boolean {
  if (ctx.revokedBefore !== undefined && at < ctx.revokedBefore) return true;
  return apps.some((a) => a !== undefined && ctx.appRevokedBefore[a] !== undefined && at < ctx.appRevokedBefore[a]!);
}

/** The scopes a principal lost and why, for the target's worker (requireScope reports them). */
function deniedOf(e: Effective): Pick<Principal, "denied"> {
  return Object.keys(e.denied).length > 0 ? { denied: e.denied } : {};
}

type Mode = { kind: "app" } | { kind: "propagate"; ceiling: string[]; userId?: string } | { kind: "offline"; userId: string };

export class AuthImpl implements Auth {
  readonly url: string;
  readonly now: () => number;
  readonly backend: AuthBackend;
  readonly keys: KeyRing;
  readonly tenantKeys: TenantKeys;
  readonly contexts: ContextCache;
  readonly issuers: IssuerCache;
  readonly manifestOf: (tenantId: string, appId: string) => Promise<RootstockManifest | undefined>;
  readonly packageManifestOf: (tenantId: string, appId: string, digest: string) => Promise<RootstockManifest | undefined>;
  readonly grants: DeployGrants;
  readonly tenantDeleted: (tenantId: string) => Promise<void>;
  readonly tenantPlaced: (tenantId: string, location: TenantLocation | undefined) => Promise<void>;

  constructor(
    readonly env: PlatformEnv,
    options: AuthOptions,
  ) {
    this.url = env.ROOTSTOCK_URL.replace(/\/+$/, "");
    this.now = options.now ?? Date.now;
    this.manifestOf = options.manifest ?? (async () => undefined);
    this.packageManifestOf = options.packageManifest ?? (async () => undefined);
    const window = options.cacheMs ?? cacheWindow(env.ROOTSTOCK_AUTH_CACHE_MS);
    this.tenantDeleted = options.tenantDeleted ?? (async () => {});
    this.tenantPlaced = options.tenantPlaced ?? (async () => {});
    if (options.backend || options.now || options.fetch || options.cacheMs !== undefined) {
      this.keys = new KeyRing(() => this.backend.platform(), env.ROOTSTOCK_KEK, this.now);
      this.tenantKeys = new TenantKeys(options.fetch ?? fetch, this.now);
      this.contexts = new ContextCache(window, this.now);
      this.issuers = new IssuerCache(this.now);
    } else {
      this.keys = rings.get(this.url) ?? new KeyRing(() => this.backend.platform(), env.ROOTSTOCK_KEK, this.now);
      rings.set(this.url, this.keys);
      this.tenantKeys = tenantKeyCaches.get(this.url) ?? new TenantKeys(outboundFetch(env), this.now);
      tenantKeyCaches.set(this.url, this.tenantKeys);
      this.contexts = contextCaches.get(this.url) ?? new ContextCache(window, this.now);
      contextCaches.set(this.url, this.contexts);
      this.issuers = issuerCaches.get(this.url) ?? new IssuerCache(this.now);
      issuerCaches.set(this.url, this.issuers);
    }
    this.backend = watchWrites(options.backend ?? durableBackend(env), (tenantId) => this.contexts.invalidate(tenantId));
    this.grants = {
      propagationMs: window,
      get: (tenantId, appId) => this.backend.tenant(tenantId).getGrant(appId),
      parse: parseGrantInput,
      put: async (tenantId, appId, grant, ifMatch) => {
        const w = await this.backend.tenant(tenantId).putGrant({ ...grant, tenantId, appId }, ifMatch, crypto.randomUUID());
        if (!w.ok) throw new RootstockError("E_CONFLICT", "the grant changed; send If-Match with its current revision", w.revision !== undefined ? { revision: w.revision } : {});
        return w.grant;
      },
      restore: async (tenantId, appId, previous, written) => {
        const state = this.backend.tenant(tenantId);
        try {
          if (!previous) {
            if ((await state.getGrant(appId))?.revision === written.revision) await state.deleteGrant(appId);
            return;
          }
          const { grantId: _g, revision: _r, ...input } = previous;
          await state.putGrant(input, written.revision, previous.grantId);
        } catch (e) {
          console.error(JSON.stringify({ rootstock: "error", tenantId, appId, message: "could not put the grant back after a failed deployment", cause: String(e) }));
        }
      },
      requests: authRequests,
    };
  }

  /** What a request needs from the tenant: from the isolate's cache, at most the cache window old. `ceilings`: named ceilings to read. */
  context(tenantId: string, userId: string | undefined, appIds: string[], ceilings: string[] = []): Promise<TenantContext> {
    return this.contexts.get(tenantId, userId, appIds, () => this.backend.tenant(tenantId).context(userId, appIds, ceilings), ceilings);
  }

  nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  // ---- credentials ----

  /** Verify a host-signed JWT (assertion or admin JWT): signature by the tenant's keys, lifetime, jti once. */
  async verifyHostJwt(jwt: DecodedJwt, tenant: Tenant, state: RemoteAuthState, code: "E_ASSERTION_INVALID" | "E_UNAUTHENTICATED"): Promise<void> {
    const p = jwt.payload;
    const key = await this.tenantKeys.keyFor(tenant, jwt);
    if (!key || !(await verifyJwtSignature(jwt, key))) throw new RootstockError(code, "signature does not verify with the tenant's keys");
    const now = this.nowSeconds();
    const iat = p.iat;
    const exp = p.exp;
    if (typeof iat !== "number" || typeof exp !== "number") throw new RootstockError(code, "iat and exp are required");
    if (iat > now + CLOCK_SKEW_SECONDS) throw new RootstockError(code, "iat is in the future");
    if (exp <= now - CLOCK_SKEW_SECONDS) throw new RootstockError(code, "expired", { reason: "expired" });
    if (exp - iat > MAX_ASSERTION_SECONDS) throw new RootstockError(code, `exp - iat must be at most ${MAX_ASSERTION_SECONDS} s`);
    const jti = str(p.jti);
    if (!jti || jti.length > 256) throw new RootstockError(code, "a jti of at most 256 characters is required");
    if (!(await state.useJti(jti, (exp + CLOCK_SKEW_SECONDS) * 1000, this.now()))) throw new RootstockError(code, "jti was already used");
  }

  /**
   * The tenant of a static admin key from ROOTSTOCK_ADMIN_KEYS: "tenant:key" or "tenant:key:expiry" pairs, comma
   * separated, the expiry an ISO 8601 date or date-time. A key whose expiry does not parse is never accepted.
   */
  staticAdminTenant(token: string): { tenantId: string } | { expired: true } | undefined {
    for (const pair of (this.env.ROOTSTOCK_ADMIN_KEYS ?? "").split(",")) {
      const i = pair.indexOf(":");
      if (i <= 0) continue;
      const tenantId = pair.slice(0, i).trim();
      let key = pair.slice(i + 1).trim();
      let expires: number | undefined;
      const dated = STATIC_KEY_EXPIRY.exec(key);
      if (dated) {
        key = dated[1]!;
        expires = Date.parse(dated[2]!);
        if (Number.isNaN(expires)) continue;
      }
      if (key === "" || !safeEqual(key, token)) continue;
      return expires !== undefined && this.now() >= expires ? { expired: true } : { tenantId };
    }
    return undefined;
  }

  private readonly admins = new WeakMap<Request, Promise<AdminIdentity>>();

  /** The tenant and credential of an admin request. Verified once per request: an admin JWT's jti is single use. */
  admin(request: Request): Promise<AdminIdentity> {
    let verified = this.admins.get(request);
    if (!verified) {
      verified = this.verifyAdmin(request);
      this.admins.set(request, verified);
    }
    return verified;
  }

  private async verifyAdmin(request: Request): Promise<AdminIdentity> {
    const token = bearer(request);
    if (!token) throw new RootstockError("E_UNAUTHENTICATED", "admin credentials are required");
    if (!isJwt(token)) {
      const found = this.staticAdminTenant(token);
      if (!found) throw new RootstockError("E_UNAUTHENTICATED", "unknown admin key");
      if ("expired" in found) throw new RootstockError("E_UNAUTHENTICATED", "the admin key has expired");
      return { tenantId: found.tenantId, actor: { kind: "admin-key" } };
    }
    let jwt: DecodedJwt;
    try {
      jwt = decodeJwt(token);
    } catch {
      throw new RootstockError("E_UNAUTHENTICATED", "malformed admin JWT");
    }
    const tenantId = str(jwt.payload.iss);
    if (!tenantId || !TENANT_ID_PATTERN.test(tenantId) || jwt.payload.sub !== tenantId) throw new RootstockError("E_UNAUTHENTICATED", "an admin JWT has iss = sub = the tenant id");
    if (!audienceIncludes(jwt.payload.aud, [this.url])) throw new RootstockError("E_UNAUTHENTICATED", `an admin JWT has aud ${this.url}`);
    const state = this.backend.tenant(tenantId);
    const tenant = await state.getTenant();
    if (!tenant) throw new RootstockError("E_UNAUTHENTICATED", "unknown tenant");
    await this.verifyHostJwt(jwt, tenant, state, "E_UNAUTHENTICATED");
    const kid = str(jwt.header.kid);
    return { tenantId, actor: kid ? { kind: "tenant-key", kid } : { kind: "tenant-key" } };
  }

  operator(request: Request): void {
    const key = this.env.ROOTSTOCK_OPERATOR_KEY;
    const token = bearer(request);
    if (!key || !token || !safeEqual(key, token)) throw new RootstockError("E_UNAUTHENTICATED", "the operator key is required");
  }

  /** Verify a Rootstock access token for `aud`. */
  async verifyAccessToken(token: string, aud: string, tenantId: string): Promise<AccessTokenClaims> {
    let jwt: DecodedJwt;
    try {
      jwt = decodeJwt(token);
    } catch {
      throw new RootstockError("E_TOKEN_INVALID", "malformed token");
    }
    if (jwt.header.typ !== "at+jwt") throw new RootstockError("E_TOKEN_INVALID", "not a Rootstock access token");
    const key = await this.keys.verifier(jwt.header.kid);
    if (!key || !(await verifyJwtSignature(jwt, key))) throw new RootstockError("E_TOKEN_INVALID", "signature does not verify");
    const c = jwt.payload as unknown as AccessTokenClaims;
    const now = this.nowSeconds();
    if (c.iss !== this.url) throw new RootstockError("E_TOKEN_INVALID", "wrong issuer");
    if (c.aud !== aud) throw new RootstockError("E_TOKEN_INVALID", `the token is for ${String(c.aud)}, not ${aud}`);
    if (c.tnt !== tenantId) throw new RootstockError("E_TOKEN_INVALID", "the token is for another tenant");
    if (typeof c.exp !== "number" || c.exp <= now - CLOCK_SKEW_SECONDS) throw new RootstockError("E_TOKEN_INVALID", "expired", { reason: "expired" });
    if (typeof c.iat !== "number" || c.iat > now + CLOCK_SKEW_SECONDS) throw new RootstockError("E_TOKEN_INVALID", "iat is in the future");
    if (typeof c.scope !== "string") throw new RootstockError("E_TOKEN_INVALID", "no scope");
    return c;
  }

  async signAccessToken(claims: Omit<AccessTokenClaims, "iss" | "iat" | "exp" | "jti">, ttlSeconds: number): Promise<{ token: string; exp: number }> {
    const { kid, key } = await this.keys.signer();
    const iat = this.nowSeconds();
    const exp = iat + ttlSeconds;
    const payload: AccessTokenClaims = { iss: this.url, ...claims, iat, exp, jti: crypto.randomUUID() };
    return { token: await signJwt({ alg: "EdDSA", kid, typ: "at+jwt" }, payload, key), exp };
  }

  tokenTtl(ctx: TenantContext): number {
    return Math.min(TOKEN_TTL_MAX, Math.max(TOKEN_TTL_MIN, Math.floor(ctx.policy.accessTokenTtlSeconds)));
  }

  // ---- effective scopes ----

  /** Policy checks for a client token, at exchange and on every request. */
  checkClient(ctx: TenantContext, c: { sub?: string; azp?: string; via: "graft" | "direct" }): void {
    if (c.sub === undefined && !ctx.policy.allowAnonymousClients) throw new RootstockError("E_FORBIDDEN", "the tenant does not accept anonymous clients");
    if (c.azp === undefined && !ctx.policy.allowClientsWithoutApp) throw new RootstockError("E_FORBIDDEN", "the tenant does not accept clients without a source app");
    if (c.via === "direct" && !ctx.policy.allowDirectClients) throw new RootstockError("E_FORBIDDEN", "the tenant accepts only clients a Graft host proxy vouches for");
  }

  /** The user's unexpired consent for an app (the context's user), online or offline. */
  onlineConsent(ctx: TenantContext, appId: string): StoredConsent | undefined {
    const consent = ctx.consents[appId];
    return consent && (consent.expiresAt === undefined || consent.expiresAt > this.now()) ? consent : undefined;
  }

  /** Whether a client through `azp` to `target` needs the user's consent: the policy, a user, and another app. */
  clientConsentRequired(ctx: TenantContext, c: { hostDelegated: boolean; sub?: string; azp?: string; target: string }): boolean {
    const policy = ctx.policy.requireConsentForClient || ctx.policy.requireConsentForDelegation;
    return !c.hostDelegated && policy && c.sub !== undefined && c.azp !== undefined && c.azp !== c.target;
  }

  /** Scopes of a user (or anonymous client) on `targetAppId`, through `azp` if set. */
  userScopes(ctx: TenantContext, target: string, manifest: RootstockManifest, c: { ceiling: string[]; sub?: string; azp?: string; consentRequired: boolean }): Effective & { grant?: AppGrant; consent?: StoredConsent } {
    const who: ScopePrincipal = c.sub === undefined ? "anonymous" : "user";
    const grant = c.azp !== undefined ? ctx.grants[c.azp] : undefined;
    const consent = c.azp !== undefined && c.consentRequired ? this.onlineConsent(ctx, c.azp) : undefined;
    const e = effectiveAppScopes(target, {
      declared: manifest.auth?.scopes,
      who: who === "anonymous" ? "anonymous" : "user",
      ceiling: c.ceiling,
      ...(c.azp !== undefined ? { via: { permissions: grant?.delegate, self: c.azp === target } } : {}),
      ...(c.consentRequired ? { consent: consent?.scopes ?? null } : {}),
    });
    return { ...e, ...(grant ? { grant } : {}), ...(consent ? { consent } : {}) };
  }

  // ---- Auth ----

  async authenticate(request: Request, target: Target, manifest: RootstockManifest): Promise<Principal> {
    const requestId = requestIdOf(request);
    const token = bearer(request);
    if (!token) {
      const ctx = await this.context(target.tenantId, undefined, [target.appId]);
      // A deleted tenant's apps serve nothing, their public paths included.
      if (!ctx.tenant && !staticTenantIds(this.env).includes(target.tenantId)) throw new RootstockError("E_NOT_FOUND", "no such tenant or app");
      const grant = ctx.grants[target.appId];
      if (publicPrefixFor(target.path, manifest, grant) !== undefined) return { tenantId: target.tenantId, kind: "anonymous", scopes: [], requestId };
      throw new RootstockError("E_UNAUTHENTICATED", "credentials are required");
    }
    if (isAccessToken(token)) return this.principalFromToken(token, target, manifest, requestId);
    // A static admin key opens the admin API only: on app paths the host signs an admin JWT.
    if (!isJwt(token)) throw new RootstockError("E_UNAUTHENTICATED", "static admin keys are accepted on /v1 only; send an access token or an admin JWT");
    const { tenantId } = await this.admin(request);
    if (tenantId !== target.tenantId) throw new RootstockError("E_TOKEN_INVALID", "the admin credentials are for another tenant");
    return { tenantId, kind: "host", scopes: ["*"], requestId };
  }

  async principalFromToken(token: string, target: Target, manifest: RootstockManifest, requestId: string): Promise<Principal> {
    const c = await this.verifyAccessToken(token, `app:${target.appId}`, target.tenantId);
    const sub = str(c.sub);
    const azp = str(c.azp);
    const ceiling = c.scope.split(" ").filter((s) => s !== "");
    const ctx = await this.context(target.tenantId, sub, azp !== undefined ? [azp, target.appId] : [target.appId], ceilingRoles(ceiling));
    if (!ctx.tenant) throw new RootstockError("E_TOKEN_INVALID", "unknown tenant");
    if (sub !== undefined && revoked(ctx, [azp, target.appId], c.iat * 1000)) throw new RootstockError("E_TOKEN_INVALID", "revoked", { reason: "revoked" });
    const hostDelegated = c.act?.sub === "host";
    const via = c.via ?? "direct";
    if (!hostDelegated) this.checkClient(ctx, { ...(sub !== undefined ? { sub } : {}), ...(azp !== undefined ? { azp } : {}), via });
    const e = this.userScopes(ctx, target.appId, manifest, {
      ceiling: expandCeiling(ceiling, ctx.ceilings),
      ...(sub !== undefined ? { sub } : {}),
      ...(azp !== undefined ? { azp } : {}),
      consentRequired: this.clientConsentRequired(ctx, { hostDelegated, ...(sub !== undefined ? { sub } : {}), ...(azp !== undefined ? { azp } : {}), target: target.appId }),
    });
    if (e.scopes.length === 0) throw scopeError(e, target.appId, { ...(azp !== undefined ? { appId: azp } : {}), ...(sub !== undefined ? { userId: sub } : {}), who: sub === undefined ? "anonymous" : "user" });
    return {
      tenantId: target.tenantId,
      kind: hostDelegated ? "user-delegated" : "client",
      ...(azp !== undefined ? { appId: azp } : {}),
      ...(sub !== undefined ? { userId: sub } : {}),
      scopes: e.scopes,
      ...(e.grant ? { grantId: e.grant.grantId } : {}),
      ...(e.consent ? { consentId: e.consent.consentId } : {}),
      ...(hostDelegated ? {} : { via }),
      ...(c.claims ? { claims: c.claims } : {}),
      ceiling,
      ...deniedOf(e),
      requestId,
    };
  }

  /** How a call from inside an app acts: its own identity, the propagated user, or a user offline. */
  mode(from: Principal, options: { as?: "app"; userId?: string }): Mode {
    if (options.userId !== undefined) return { kind: "offline", userId: options.userId };
    if (options.as === "app" || (from.kind !== "client" && from.kind !== "user-delegated")) return { kind: "app" };
    return { kind: "propagate", ceiling: from.ceiling ?? [], ...(from.userId !== undefined ? { userId: from.userId } : {}) };
  }

  /** The offline consent of a user for an app, checked against the grant, expiry, policy and revocation. */
  offlineConsent(ctx: TenantContext, appId: string, userId: string): StoredConsent {
    const grant = ctx.grants[appId];
    const consent = ctx.consents[appId];
    // The code stays E_CONSENT_REQUIRED whatever is missing; detail.reason says which it is.
    const missing = (reason: "grant" | "consent", message: string) =>
      new RootstockError("E_CONSENT_REQUIRED", message, { permissions: permissionsToCeiling(grant?.delegate ?? []), appId, userId, reason, offline: true });
    if (!grant?.offline) throw missing("grant", `${appId} has no offline grant`);
    if (!consent?.offline) throw missing("consent", "the user has no offline consent for this app");
    const expiresAt = consent.expiresAt ?? consent.recordedAt + ctx.policy.offlineConsentMaxDays * 86_400_000;
    if (expiresAt <= this.now()) throw missing("consent", "the user's offline consent has expired");
    if (revoked(ctx, [appId], consent.recordedAt)) throw missing("consent", "the user's consent was revoked");
    // Offline, the consent is the ceiling: one from before the user's ceiling changed must be renewed.
    if (ctx.ceilingChangedAt !== undefined && consent.recordedAt < ctx.ceilingChangedAt) throw missing("consent", "the user's ceiling changed after the offline consent was recorded; record it again");
    return consent;
  }

  async delegate(
    from: Principal,
    caller: { tenantId: string; appId: string },
    target: { appId: string; manifest: RootstockManifest },
    options: { as?: "app"; userId?: string },
  ): Promise<Principal> {
    if (from.tenantId !== caller.tenantId) throw new RootstockError("E_FORBIDDEN", "the principal belongs to another tenant");
    const chain = [...(from.chain ?? []), caller.appId];
    if (chain.length > MAX_CHAIN) throw new RootstockError("E_CHAIN_TOO_LONG", `${chain.join(" → ")} → ${target.appId}`, { chain });
    const mode = this.mode(from, options);
    const userId = mode.kind === "app" ? undefined : mode.userId;
    const ctx = await this.context(caller.tenantId, userId, [caller.appId], mode.kind === "propagate" ? ceilingRoles(mode.ceiling) : []);
    const grant = ctx.grants[caller.appId];
    const self = caller.appId === target.appId;
    const base = { tenantId: caller.tenantId, requestId: from.requestId, chain };
    if (mode.kind === "app") {
      const e = effectiveAppScopes(target.appId, { declared: target.manifest.auth?.scopes, who: "app", via: { permissions: grant?.app, self } });
      if (e.scopes.length === 0) throw scopeError(e, target.appId, { appId: caller.appId, who: "app" });
      return { ...base, kind: "app", appId: caller.appId, scopes: e.scopes, ...(grant ? { grantId: grant.grantId } : {}), ...deniedOf(e) };
    }
    let ceiling: string[];
    let consentId: string | undefined;
    let consent: readonly Permission[] | null | undefined;
    if (mode.kind === "offline") {
      const offline = this.offlineConsent(ctx, caller.appId, mode.userId);
      ceiling = permissionsToCeiling(offline.scopes);
      consentId = offline.consentId;
    } else {
      ceiling = mode.ceiling;
      // Across apps, for a user, the tenant may want the user's say: the consent for the calling app.
      if (ctx.policy.requireConsentForDelegation && userId !== undefined && !self) {
        const online = this.onlineConsent(ctx, caller.appId);
        consent = online?.scopes ?? null;
        consentId = online?.consentId;
      }
    }
    const e = effectiveAppScopes(target.appId, {
      declared: target.manifest.auth?.scopes,
      who: userId === undefined ? "anonymous" : "user",
      ceiling: expandCeiling(ceiling, ctx.ceilings),
      via: { permissions: grant?.delegate, self },
      ...(consent !== undefined ? { consent } : {}),
    });
    if (e.scopes.length === 0) throw scopeError(e, target.appId, { appId: caller.appId, ...(userId !== undefined ? { userId } : {}), who: userId === undefined ? "anonymous" : "user" });
    return {
      ...base,
      kind: "user-delegated",
      appId: caller.appId,
      ...(userId !== undefined ? { userId } : {}),
      scopes: e.scopes,
      ...(grant ? { grantId: grant.grantId } : {}),
      ...(consentId !== undefined ? { consentId } : {}),
      ...(mode.kind === "propagate" && from.claims ? { claims: from.claims } : {}),
      ceiling,
      ...deniedOf(e),
    };
  }

  async hostToken(from: Principal, caller: { tenantId: string; appId: string }, options: { as?: "app"; userId?: string }): Promise<{ token: string; url: string }> {
    if (from.tenantId !== caller.tenantId) throw new RootstockError("E_FORBIDDEN", "the principal belongs to another tenant");
    const mode = this.mode(from, options);
    const userId = mode.kind === "app" ? undefined : mode.userId;
    const ctx = await this.context(caller.tenantId, userId, [caller.appId], mode.kind === "propagate" ? ceilingRoles(mode.ceiling) : []);
    const url = ctx.tenant?.hostUrl;
    if (!url) throw new RootstockError("E_NOT_FOUND", "the tenant registered no hostUrl");
    const grant = ctx.grants[caller.appId];
    let e: Effective;
    if (mode.kind === "app") {
      e = effectiveHostScopes({ declared: ctx.hostScopes, who: "app", via: { permissions: grant?.app, self: false } });
    } else {
      const ceiling = mode.kind === "offline" ? permissionsToCeiling(this.offlineConsent(ctx, caller.appId, mode.userId).scopes) : expandCeiling(mode.ceiling, ctx.ceilings);
      const consentRequired = mode.kind === "propagate" && ctx.policy.requireConsentForDelegation && userId !== undefined;
      e = effectiveHostScopes({
        declared: ctx.hostScopes,
        who: userId === undefined ? "anonymous" : "user",
        ceiling,
        via: { permissions: grant?.delegate, self: false },
        ...(consentRequired ? { consent: this.onlineConsent(ctx, caller.appId)?.scopes ?? null } : {}),
      });
      // A host token may carry no scope (the host decides), except when it is the user's consent that took them all.
      const denial = e.scopes.length === 0 ? denialOf(e.denied) : undefined;
      if (denial?.reason === "consent") {
        const permissions = denial.scopes.map((s) => `host:${s}`);
        throw authorizationError(`host: the user has not consented to ${permissions.join(", ")} for ${caller.appId}`, { permissions, appId: caller.appId, ...(userId !== undefined ? { userId } : {}), reason: "consent" });
      }
    }
    const { token } = await this.signAccessToken(
      {
        aud: "host",
        tnt: caller.tenantId,
        ...(userId !== undefined ? { sub: userId } : {}),
        azp: caller.appId,
        act: { sub: `app:${caller.appId}` },
        scope: e.scopes.join(" "),
        ...deniedOf(e),
        ...(mode.kind === "propagate" && from.claims ? { claims: from.claims } : {}),
      },
      Math.min(this.tokenTtl(ctx), MAX_ASSERTION_SECONDS),
    );
    return { token, url };
  }

  async tenantIds(): Promise<string[]> {
    return [...new Set([...(await this.backend.platform().tenantIds()), ...staticTenantIds(this.env)])];
  }

  async hasTenant(tenantId: string): Promise<boolean> {
    if (staticTenantIds(this.env).includes(tenantId)) return true;
    return Boolean((await this.context(tenantId, undefined, [])).tenant);
  }

  appPrincipal(tenantId: string, appId: string, requestId: string): Principal {
    return { tenantId, kind: "app", appId, scopes: ["*"], requestId };
  }

  async appPermissions(tenantId: string, appId: string): Promise<Permission[]> {
    return (await this.backend.tenant(tenantId).getGrant(appId))?.app ?? [];
  }

  infraGrants(tenantId: string): Promise<InfraGrant[]> {
    return this.backend.tenant(tenantId).infraGrants();
  }

  handle(request: Request, url: URL): Promise<Response | undefined> {
    return handleApi(this, request, url);
  }

  // ---- token exchange ----

  async exchange(form: Record<string, string>, fresh = false): Promise<{ access_token: string; expires_in: number; scope: string }> {
    if (form.grant_type !== TOKEN_EXCHANGE_GRANT) throw new RootstockError("E_REQUEST_INVALID", `grant_type must be ${TOKEN_EXCHANGE_GRANT}`);
    if (form.subject_token_type !== JWT_TOKEN_TYPE) throw new RootstockError("E_REQUEST_INVALID", `subject_token_type must be ${JWT_TOKEN_TYPE}`);
    const audience = form.audience ?? "";
    const appId = audience.startsWith("app:") ? audience.slice(4) : "";
    if (!isAppId(appId)) throw new RootstockError("E_REQUEST_INVALID", "audience must be app:<appId>");
    let jwt: DecodedJwt;
    try {
      jwt = decodeJwt(form.subject_token ?? "");
    } catch {
      throw new RootstockError("E_ASSERTION_INVALID", "subject_token is not a signed JWT");
    }
    const p = jwt.payload;
    const issuer = str(p.iss);
    const tenantId = issuer !== undefined ? await this.issuers.get(issuer, () => this.backend.platform().tenantByIssuer(issuer)) : undefined;
    if (tenantId === undefined) throw new RootstockError("E_ASSERTION_INVALID", "unknown issuer");
    const state = this.backend.tenant(tenantId);
    const sub = str(p.sub);
    const azp = str(p.azp);
    if (azp !== undefined && !isAppId(azp)) throw new RootstockError("E_ASSERTION_INVALID", "azp is not an app id");
    if (p.via !== undefined && p.via !== "graft" && p.via !== "direct") throw new RootstockError("E_ASSERTION_INVALID", 'via is "graft" or "direct"');
    if (p.target !== undefined && p.target !== appId) throw new RootstockError("E_ASSERTION_INVALID", "the assertion is bound to another target");
    if (typeof p.scope !== "string") throw new RootstockError("E_ASSERTION_INVALID", "scope is required");
    for (const [what, scope] of [["the assertion's scope", p.scope], ["scope", form.scope]] as const) {
      const bytes = scope === undefined ? 0 : new TextEncoder().encode(scope).length;
      if (bytes > MAX_SCOPE_BYTES) {
        throw new RootstockError(what === "scope" ? "E_REQUEST_INVALID" : "E_ASSERTION_INVALID", `${what} has ${bytes} bytes, over ${MAX_SCOPE_BYTES}: name the ceiling (role:<name>) instead of listing it`, { bytes, limit: MAX_SCOPE_BYTES });
      }
    }
    let ceiling = normalizeCeiling(p.scope, appId);
    const roles = ceilingRoles(ceiling);
    if (roles.length > MAX_CEILING_REFS) throw new RootstockError("E_ASSERTION_INVALID", `the assertion refers to ${roles.length} named ceilings, over ${MAX_CEILING_REFS}`);
    if (!audienceIncludes(p.aud, ["rootstock", this.url])) throw new RootstockError("E_ASSERTION_INVALID", `aud must be "rootstock" or ${this.url}`);
    const ctx = await state.context(sub, azp !== undefined ? [azp, appId] : [appId], roles);
    if (!ctx.tenant || ctx.tenant.issuer !== issuer) {
      // The isolate's index may be stale (the issuer moved to another tenant): read it once more.
      this.issuers.forget(issuer!);
      if (!fresh) return this.exchange(form, true);
      throw new RootstockError("E_ASSERTION_INVALID", "unknown issuer");
    }
    await this.verifyHostJwt(jwt, ctx.tenant, state, "E_ASSERTION_INVALID");
    // Counted once the assertion is verified, so that nobody else can use up a tenant's exchanges.
    await createLimiter(this.env).token(tenantId);
    if (sub !== undefined && revoked(ctx, [azp, appId], (p.iat as number) * 1000)) throw new RootstockError("E_ASSERTION_INVALID", "revoked");
    const hostDelegated = p.via === undefined && azp === undefined && sub !== undefined;
    const via = (p.via as "graft" | "direct" | undefined) ?? "direct";
    if (!hostDelegated) this.checkClient(ctx, { ...(sub !== undefined ? { sub } : {}), ...(azp !== undefined ? { azp } : {}), via });
    const manifest = await this.manifestOf(tenantId, appId);
    if (!manifest) throw new RootstockError("E_NO_DEPLOYMENT", `${appId} has no active deployment`);
    const unknown = roles.filter((r) => !(r in ctx.ceilings));
    if (unknown.length > 0) throw new RootstockError("E_ASSERTION_INVALID", `no named ceiling ${unknown.join(", ")}`, { ceilings: unknown });
    // The token keeps role:<name> as it is (the gateway expands it on every request); a narrowing needs the entries.
    if (form.scope !== undefined) ceiling = intersectCeilings(expandCeiling(ceiling, ctx.ceilings), normalizeCeiling(form.scope, appId));
    const e = this.userScopes(ctx, appId, manifest, {
      ceiling: expandCeiling(ceiling, ctx.ceilings),
      ...(sub !== undefined ? { sub } : {}),
      ...(azp !== undefined ? { azp } : {}),
      consentRequired: this.clientConsentRequired(ctx, { hostDelegated, ...(sub !== undefined ? { sub } : {}), ...(azp !== undefined ? { azp } : {}), target: appId }),
    });
    if (e.scopes.length === 0) throw scopeError(e, appId, { ...(azp !== undefined ? { appId: azp } : {}), ...(sub !== undefined ? { userId: sub } : {}), who: sub === undefined ? "anonymous" : "user" });
    const claims = p.claims !== null && typeof p.claims === "object" && !Array.isArray(p.claims) ? (p.claims as Record<string, unknown>) : undefined;
    const ttl = this.tokenTtl(ctx);
    const { token } = await this.signAccessToken(
      {
        aud: audience,
        tnt: tenantId,
        ...(sub !== undefined ? { sub } : {}),
        ...(azp !== undefined ? { azp } : {}),
        ...(hostDelegated ? { act: { sub: "host" } } : { via }),
        scope: ceiling.join(" "),
        ...(claims ? { claims } : {}),
      },
      ttl,
    );
    return { access_token: token, expires_in: ttl, scope: e.scopes.join(" ") };
  }
}
