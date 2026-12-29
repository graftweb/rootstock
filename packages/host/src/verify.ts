import { decodeJwt, importJwk, verifyJwtSignature } from "@graftweb/rootstock-protocol";
import type { AccessTokenClaims, AuthorizationReason, PublicJwk } from "@graftweb/rootstock-protocol";
import { RootstockApiError, trimUrl } from "./http.js";

export interface HostVerifierOptions {
  /** The gateway URL: the tokens' issuer, and where /.well-known/jwks.json is. */
  url: string;
  /** Accept tokens of this tenant only. */
  tenantId?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** What a verified host token says: which app calls, for which user, with which host scopes. */
export interface HostCall {
  tenantId: string;
  /** The calling app. */
  appId: string;
  /** The user the app acts for; absent when it acts with its own permissions. */
  userId?: string;
  /** Effective host scopes, local names. */
  scopes: string[];
  /**
   * Host scopes the call lost, and why (ceiling, grant or consent): a host that refuses a call for
   * one of them can tell the app which permission is missing and who can give it.
   */
  denied?: Record<string, AuthorizationReason>;
  claims?: Record<string, unknown>;
  token: AccessTokenClaims;
}

const CACHE_MS = 5 * 60 * 1000;
const MISS_MS = 10 * 1000;

/**
 * Verify the tokens Rootstock sends the host backend (env.RS.host() in an app): signature by
 * Rootstock's published keys, issuer, aud "host", lifetime, and the tenant if given.
 */
export function createHostVerifier(options: HostVerifierOptions) {
  const url = trimUrl(options.url);
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let keys: { at: number; byKid: Map<string, Promise<CryptoKey>> } | undefined;
  let lastMiss = 0;

  async function load(): Promise<Map<string, Promise<CryptoKey>>> {
    const res = await fetcher(url + "/.well-known/jwks.json");
    if (!res.ok) throw new RootstockApiError("E_INTERNAL", `JWKS: HTTP ${res.status}`, res.status);
    const body = (await res.json()) as { keys: PublicJwk[] };
    const byKid = new Map<string, Promise<CryptoKey>>();
    for (const k of body.keys ?? []) if (k.kid) byKid.set(k.kid, importJwk(k, "verify").then((r) => r.key));
    keys = { at: now(), byKid };
    return byKid;
  }

  async function keyFor(kid: string | undefined): Promise<CryptoKey | undefined> {
    if (kid === undefined) return undefined;
    let byKid = keys && now() - keys.at < CACHE_MS ? keys.byKid : await load();
    if (!byKid.has(kid) && now() - lastMiss > MISS_MS) {
      lastMiss = now();
      byKid = await load();
    }
    return byKid.get(kid);
  }

  const fail = (message: string) => new RootstockApiError("E_TOKEN_INVALID", message, 401);

  return {
    /** Verify a token (the Bearer value). Throws RootstockApiError E_TOKEN_INVALID. */
    async verify(token: string): Promise<HostCall> {
      let jwt;
      try {
        jwt = decodeJwt(token);
      } catch {
        throw fail("malformed token");
      }
      if (jwt.header.typ !== "at+jwt") throw fail("not a Rootstock access token");
      const key = await keyFor(jwt.header.kid);
      if (!key || !(await verifyJwtSignature(jwt, key))) throw fail("signature does not verify");
      const c = jwt.payload as unknown as AccessTokenClaims;
      const t = Math.floor(now() / 1000);
      if (c.iss !== url) throw fail("wrong issuer");
      if (c.aud !== "host") throw fail("not a token for the host");
      if (typeof c.exp !== "number" || c.exp <= t - 60) throw fail("expired");
      if (typeof c.iat !== "number" || c.iat > t + 60) throw fail("iat is in the future");
      if (options.tenantId !== undefined && c.tnt !== options.tenantId) throw fail("another tenant's token");
      if (typeof c.azp !== "string") throw fail("no calling app");
      return {
        tenantId: c.tnt,
        appId: c.azp,
        ...(c.sub !== undefined ? { userId: c.sub } : {}),
        scopes: typeof c.scope === "string" ? c.scope.split(" ").filter((s) => s !== "") : [],
        ...(c.denied !== null && typeof c.denied === "object" ? { denied: c.denied } : {}),
        ...(c.claims ? { claims: c.claims } : {}),
        token: c,
      };
    },
    /** Verify the Authorization header of a request. */
    async verifyRequest(request: Request): Promise<HostCall> {
      const m = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "");
      if (!m) throw new RootstockApiError("E_UNAUTHENTICATED", "a Bearer token is required", 401);
      return this.verify(m[1]!);
    },
  };
}

export type HostVerifier = ReturnType<typeof createHostVerifier>;
