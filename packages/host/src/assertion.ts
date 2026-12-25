import { signJwt } from "@graftweb/rootstock-protocol";
import type { UserAssertion } from "@graftweb/rootstock-protocol";
import type { SigningKey } from "./keys.js";

/** Longest lifetime Rootstock accepts for an assertion or admin JWT, seconds. */
export const MAX_ASSERTION_SECONDS = 300;

export interface AssertionInput {
  /** The tenant's registered issuer. */
  issuer: string;
  /** The user id; omit for an anonymous client. */
  sub?: string;
  /** The user's ceiling: "*" (default), full names ("app:<id>:<scope>", "host:<scope>") or the target's bare scope names. */
  scope?: string;
  /** The source app. A Graft host proxy takes it from the router's caller, never from the app. */
  azp?: string;
  /** Omit, with no azp and a sub, when the host backend itself acts for the user. */
  via?: "graft" | "direct";
  /** Bind the assertion to one target app. */
  target?: string;
  /** Passed to the app as principal.claims; not used for authorization. */
  claims?: Record<string, unknown>;
  authTime?: number;
  /** Default 60, at most 300. */
  ttlSeconds?: number;
  /** Default "rootstock". */
  audience?: string;
  /** Epoch milliseconds; default Date.now(). */
  now?: number;
}

function times(ttlSeconds: number | undefined, now: number | undefined): { iat: number; exp: number } {
  const ttl = ttlSeconds ?? 60;
  if (!(ttl > 0 && ttl <= MAX_ASSERTION_SECONDS)) throw new RangeError(`ttlSeconds must be in (0, ${MAX_ASSERTION_SECONDS}]`);
  const iat = Math.floor((now ?? Date.now()) / 1000);
  return { iat, exp: iat + Math.floor(ttl) };
}

/** Sign a user assertion for POST /v1/token. */
export async function signAssertion(key: SigningKey, input: AssertionInput): Promise<string> {
  const claims: UserAssertion = {
    iss: input.issuer,
    aud: input.audience ?? "rootstock",
    ...(input.sub !== undefined ? { sub: input.sub } : {}),
    ...times(input.ttlSeconds, input.now),
    jti: crypto.randomUUID(),
    scope: input.scope ?? "*",
    ...(input.azp !== undefined ? { azp: input.azp } : {}),
    ...(input.via !== undefined ? { via: input.via } : {}),
    ...(input.target !== undefined ? { target: input.target } : {}),
    ...(input.claims !== undefined ? { claims: input.claims } : {}),
    ...(input.authTime !== undefined ? { auth_time: input.authTime } : {}),
  };
  return signJwt({ alg: key.alg, kid: key.kid, typ: "JWT" }, claims, key.key);
}

/** Sign a private_key_jwt for the admin API: iss = sub = tenantId, aud = the gateway URL. */
export async function signAdminJwt(key: SigningKey, input: { tenantId: string; url: string; ttlSeconds?: number; now?: number }): Promise<string> {
  return signJwt(
    { alg: key.alg, kid: key.kid, typ: "JWT" },
    { iss: input.tenantId, sub: input.tenantId, aud: input.url.replace(/\/+$/, ""), ...times(input.ttlSeconds, input.now), jti: crypto.randomUUID() },
    key.key,
  );
}
