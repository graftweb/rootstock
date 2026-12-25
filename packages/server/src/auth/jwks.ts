/*
 * A tenant's verification keys: inline in its registration, or fetched from its jwksUri and
 * cached. A kid the cache does not know refetches, at most every MISS_REFETCH_MS.
 */
import { importJwk, jwkAlg } from "@graftweb/rootstock-protocol";
import type { DecodedJwt, PublicJwk, Tenant } from "@graftweb/rootstock-protocol";

export const JWKS_CACHE_MS = 5 * 60 * 1000;
export const MISS_REFETCH_MS = 30 * 1000;

interface Entry {
  at: number;
  keys: PublicJwk[];
}

export class TenantKeys {
  private readonly uris = new Map<string, Entry>();
  private readonly imported = new Map<string, Promise<CryptoKey>>();

  constructor(
    private readonly fetcher: typeof fetch,
    private readonly now: () => number,
  ) {}

  private async fetchUri(uri: string): Promise<PublicJwk[]> {
    const res = await this.fetcher(uri, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`JWKS ${uri}: HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: unknown };
    const keys = Array.isArray(body.keys) ? (body.keys as PublicJwk[]) : [];
    this.uris.set(uri, { at: this.now(), keys });
    return keys;
  }

  private async keysOf(tenant: Tenant, refresh: boolean): Promise<PublicJwk[]> {
    if (tenant.jwks) return tenant.jwks.keys;
    if (!tenant.jwksUri) return [];
    const hit = this.uris.get(tenant.jwksUri);
    const now = this.now();
    if (hit && now - hit.at < (refresh ? MISS_REFETCH_MS : JWKS_CACHE_MS)) return hit.keys;
    try {
      return await this.fetchUri(tenant.jwksUri);
    } catch (e) {
      if (hit) return hit.keys;
      throw e;
    }
  }

  private pick(keys: PublicJwk[], jwt: DecodedJwt): PublicJwk | undefined {
    const usable = keys.filter((k) => jwkAlg(k) === jwt.header.alg && (k.use === undefined || k.use === "sig"));
    if (jwt.header.kid !== undefined) return usable.find((k) => k.kid === jwt.header.kid);
    return usable.length === 1 ? usable[0] : undefined;
  }

  /** The tenant key that should have signed `jwt`, by kid (or the only key of its alg). */
  async keyFor(tenant: Tenant, jwt: DecodedJwt): Promise<CryptoKey | undefined> {
    let jwk = this.pick(await this.keysOf(tenant, false), jwt);
    if (!jwk && tenant.jwksUri) jwk = this.pick(await this.keysOf(tenant, true), jwt);
    if (!jwk) return undefined;
    const id = JSON.stringify([jwk.kty, jwk.crv, jwk.x, jwk.y]);
    let key = this.imported.get(id);
    if (!key) {
      key = importJwk(jwk, "verify").then((k) => k.key);
      this.imported.set(id, key);
      key.catch(() => this.imported.delete(id));
    }
    return key;
  }
}
