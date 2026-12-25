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
  /** The user's ceiling, space separated; "*" means no ceiling (the host trusts silently). */
  scope: string;
  /** The source app. A Graft host proxy takes it from the router's caller, never from the app. */
  azp?: string;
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
  /** Optional narrowing, space separated. */
  scope?: string;
}

export interface TokenResponse {
  access_token: string;
  issued_token_type: "urn:ietf:params:oauth:token-type:access_token";
  token_type: "Bearer";
  expires_in: number;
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
  scope: string;
  claims?: Record<string, unknown>;
  iat: number;
  exp: number;
  jti: string;
}
