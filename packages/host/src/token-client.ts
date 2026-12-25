import { JWT_TOKEN_TYPE, TOKEN_EXCHANGE_GRANT } from "@graftweb/rootstock-protocol";
import type { TokenResponse } from "@graftweb/rootstock-protocol";
import { signAssertion } from "./assertion.js";
import { errorFrom, trimUrl } from "./http.js";
import type { SigningKey } from "./keys.js";

export interface ExchangeRequest {
  /** The target app id; the token is valid for it only. */
  app: string;
  /** The user id; omit for an anonymous client. */
  userId?: string;
  /** The user's ceiling in the assertion (default "*": the host does not limit the user). */
  scope?: string;
  /** Narrow the token further (the exchange's scope parameter). */
  narrow?: string;
  /** The source app, taken from the Graft router's caller. */
  azp?: string;
  /** "graft" when a Graft host proxy vouches for azp; omit (with no azp) when the host backend itself acts for the user. */
  via?: "graft" | "direct";
  claims?: Record<string, unknown>;
}

export interface TokenClient {
  /** A token for the request, from the cache while it has more than 30 s left. */
  exchange(request: ExchangeRequest): Promise<TokenResponse & { expiresAt: number }>;
  /** Forget cached tokens (all, or a user's). */
  clear(userId?: string): void;
}

export interface TokenClientOptions {
  /** The gateway URL. */
  url: string;
  issuer: string;
  key: SigningKey;
  fetch?: typeof fetch;
  now?: () => number;
  /** Entries kept at most; the oldest go first. Default 1000. */
  maxEntries?: number;
}

/** Exchange host-signed assertions for Rootstock access tokens, with a cache. */
export function createTokenClient(options: TokenClientOptions): TokenClient {
  const url = trimUrl(options.url);
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const max = options.maxEntries ?? 1000;
  const cache = new Map<string, { userId?: string; value: Promise<TokenResponse & { expiresAt: number }> }>();
  const keyOf = (r: ExchangeRequest) => JSON.stringify([r.app, r.userId ?? null, r.scope ?? "*", r.narrow ?? null, r.azp ?? null, r.via ?? null, r.claims ?? null]);

  async function fetchToken(r: ExchangeRequest): Promise<TokenResponse & { expiresAt: number }> {
    const subject = await signAssertion(options.key, {
      issuer: options.issuer,
      scope: r.scope ?? "*",
      target: r.app,
      now: now(),
      ...(r.userId !== undefined ? { sub: r.userId } : {}),
      ...(r.azp !== undefined ? { azp: r.azp } : {}),
      ...(r.via !== undefined ? { via: r.via } : {}),
      ...(r.claims !== undefined ? { claims: r.claims } : {}),
    });
    const body = new URLSearchParams({ grant_type: TOKEN_EXCHANGE_GRANT, subject_token: subject, subject_token_type: JWT_TOKEN_TYPE, audience: "app:" + r.app });
    if (r.narrow !== undefined) body.set("scope", r.narrow);
    const res = await fetcher(url + "/v1/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
    if (!res.ok) throw await errorFrom(res);
    const t = (await res.json()) as TokenResponse;
    return { ...t, expiresAt: now() + t.expires_in * 1000 };
  }

  return {
    async exchange(r) {
      const k = keyOf(r);
      const hit = cache.get(k);
      if (hit) {
        try {
          const t = await hit.value;
          if (t.expiresAt - now() > 30_000) return t;
        } catch {
          // a failed exchange is not cached
        }
        cache.delete(k);
      }
      const value = fetchToken(r);
      cache.set(k, { ...(r.userId !== undefined ? { userId: r.userId } : {}), value });
      if (cache.size > max) cache.delete(cache.keys().next().value!);
      value.catch(() => {
        if (cache.get(k)?.value === value) cache.delete(k);
      });
      return value;
    },
    clear(userId) {
      if (userId === undefined) cache.clear();
      else for (const [k, v] of cache) if (v.userId === userId) cache.delete(k);
    },
  };
}
