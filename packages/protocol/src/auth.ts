import type { AuthorizationReason } from "./principal.js";

/**
 * The one thing a host must sign: who the user is, what the user may do at most, and through
 * which app the request comes. EdDSA (Ed25519) or ES256, with a kid in the tenant's JWKS.
 */
export interface UserAssertion {
  /** The tenant's registered issuer. */
  iss: string;
  aud: "rootstock" | (string & {});
  /** The user id, opaque to Rootstock. Absent for an anonymous client. */
  sub?: string;
  iat: number;
  /** exp - iat ≤ 300. */
  exp: number;
  jti: string;
  /**
   * The user's ceiling, space separated; "*" means no ceiling (the host trusts silently). Entries
   * are full names ("app:<appId>:<scope>", "app:<appId>:*", "host:<scope>", "host:*"), bare scope
   * names, which mean scopes of the exchange's target app, or "role:<name>", a named ceiling of the
   * tenant (PUT /v1/ceilings/{name}; at most 32). At most 16 KiB.
   */
  scope: string;
  /** The source app. A Graft host proxy takes it from the router's caller, never from the app. */
  azp?: string;
  /**
   * Who presents the token. Absent, with no azp and with a sub: the host backend itself acting for
   * the user (principal kind "user-delegated"). Otherwise a front end (kind "client"), "direct" when absent.
   */
  via?: "graft" | "direct";
  /** The target app id, when the host wants the assertion bound to one. */
  target?: string;
  claims?: Record<string, unknown>;
  auth_time?: number;
}

/** RFC 8693 token exchange, the subset Rootstock accepts at POST /v1/token (form encoded). */
export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
export const JWT_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:jwt";

export interface TokenExchangeRequest {
  grant_type: typeof TOKEN_EXCHANGE_GRANT;
  subject_token: string;
  subject_token_type: typeof JWT_TOKEN_TYPE;
  /** "app:<appId>" */
  audience: string;
  /** Optional narrowing of the ceiling, space separated, in the same names as UserAssertion.scope. */
  scope?: string;
}

export interface TokenResponse {
  access_token: string;
  issued_token_type: "urn:ietf:params:oauth:token-type:access_token";
  token_type: "Bearer";
  expires_in: number;
  /** The effective scopes on the target at issue time, local names. */
  scope: string;
}

/** A Rootstock access token (JWS, typ "at+jwt"). */
export interface AccessTokenClaims {
  iss: string;
  /** "app:<appId>" or "host". */
  aud: string;
  /** Tenant id. */
  tnt: string;
  sub?: string;
  azp?: string;
  via?: "graft" | "direct";
  /** RFC 8693 actor. */
  act?: { sub: string; act?: unknown };
  /**
   * aud "app:<appId>": the user's ceiling in full names and "role:<name>" entries (the gateway
   * expands and intersects it again on every request). aud "host": the effective host scopes, local names.
   */
  scope: string;
  /** aud "host": host scopes (local names) the host declares but the call lost, and why; see Principal.denied. */
  denied?: Record<string, AuthorizationReason>;
  claims?: Record<string, unknown>;
  iat: number;
  exp: number;
  jti: string;
}
