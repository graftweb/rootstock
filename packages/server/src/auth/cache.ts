/*
 * The isolate's cache of tenant contexts (grants, consents, revocations, policy, host scopes, named ceilings): one
 * round trip to the tenant's AuthObject per key and window instead of one per request. Writes made
 * through this isolate drop the tenant's entries at once; writes made elsewhere take effect here
 * within the window (docs/design §7).
 */
import type { TenantContext } from "./store.js";

/** How long a context is reused, milliseconds, unless ROOTSTOCK_AUTH_CACHE_MS says otherwise. */
export const AUTH_CACHE_MS = 2000;
/** Entries kept before expired ones are swept. */
const MAX_ENTRIES = 10_000;

/** The window from ROOTSTOCK_AUTH_CACHE_MS: a whole number of milliseconds, 0 to read every time. */
export function cacheWindow(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return AUTH_CACHE_MS;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : AUTH_CACHE_MS;
}

/** How long an isolate trusts an issuer's tenant. A stale one is caught: the exchange checks the tenant's own issuer. */
export const ISSUER_CACHE_MS = 60_000;

/**
 * The isolate's issuer → tenant index, so that a token exchange does not read the platform object, which
 * every exchange of every tenant would otherwise go to. Only issuers that have a tenant are kept: an
 * unknown one may be registered at any moment, and a failed read is no answer.
 */
export class IssuerCache {
  private readonly entries = new Map<string, { at: number; tenantId: Promise<string | undefined> }>();

  constructor(private readonly now: () => number) {}

  get(issuer: string, load: () => Promise<string | undefined>): Promise<string | undefined> {
    const now = this.now();
    const hit = this.entries.get(issuer);
    if (hit && now - hit.at < ISSUER_CACHE_MS) return hit.tenantId;
    const entry = { at: now, tenantId: load() };
    this.entries.set(issuer, entry);
    const drop = () => {
      if (this.entries.get(issuer) === entry) this.entries.delete(issuer);
    };
    entry.tenantId.then((t) => t === undefined && drop(), drop);
    if (this.entries.size > MAX_ENTRIES) for (const [k, e] of this.entries) if (now - e.at >= ISSUER_CACHE_MS) this.entries.delete(k);
    return entry.tenantId;
  }

  forget(issuer: string): void {
    this.entries.delete(issuer);
  }
}

export class ContextCache {
  private readonly entries = new Map<string, { tenantId: string; expires: number; value: Promise<TenantContext> }>();

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number,
  ) {}

  get(tenantId: string, userId: string | undefined, appIds: string[], load: () => Promise<TenantContext>, ceilings: string[] = []): Promise<TenantContext> {
    if (this.windowMs <= 0) return load();
    const key = JSON.stringify([tenantId, userId ?? null, [...new Set(appIds)].sort(), [...new Set(ceilings)].sort()]);
    const now = this.now();
    const hit = this.entries.get(key);
    if (hit && hit.expires > now) return hit.value;
    const value = load();
    const entry = { tenantId, expires: now + this.windowMs, value };
    this.entries.set(key, entry);
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    if (this.entries.size > MAX_ENTRIES) for (const [k, e] of this.entries) if (e.expires <= now) this.entries.delete(k);
    return value;
  }

  /**
   * Forget the tenant's contexts after a write to its AuthObject went through this isolate. Reads still
   * in flight are forgotten too: they may have run before the write.
   */
  invalidate(tenantId: string): void {
    for (const [k, e] of this.entries) if (e.tenantId === tenantId) this.entries.delete(k);
  }
}
