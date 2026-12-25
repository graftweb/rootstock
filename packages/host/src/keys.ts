import { base64urlEncode, importJwk, jwkAlg } from "@graftweb/rootstock-protocol";
import type { JwtAlg, PublicJwk } from "@graftweb/rootstock-protocol";

/** A private key the host signs assertions and admin JWTs with. */
export interface SigningKey {
  key: CryptoKey;
  kid: string;
  alg: JwtAlg;
}

/** The JWK a tenant registers (in its jwks or behind its jwksUri). */
export type SigningPublicJwk = PublicJwk & { kid: string; alg: JwtAlg; use: "sig" };

/** RFC 7638 thumbprint, base64url: a stable kid for a key. */
export async function jwkThumbprint(jwk: JsonWebKey): Promise<string> {
  const members = jwk.kty === "EC" ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y } : { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(members)));
  return base64urlEncode(new Uint8Array(digest));
}

function publicPart(jwk: JsonWebKey): JsonWebKey {
  return jwk.kty === "EC" ? { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } : { kty: jwk.kty, crv: jwk.crv, x: jwk.x };
}

/**
 * A new key pair. Keep privateJwk secret (a KMS or a secret store); register publicJwk with the
 * tenant. The kid is the key's thumbprint unless given.
 */
export async function generateSigningKey(alg: JwtAlg = "EdDSA", options: { kid?: string } = {}): Promise<{ key: SigningKey; publicJwk: SigningPublicJwk; privateJwk: JsonWebKey & { kid: string; alg: JwtAlg } }> {
  const params = alg === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "Ed25519" };
  const pair = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair;
  const priv = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  const kid = options.kid ?? (await jwkThumbprint(priv));
  const { alg: _a, key_ops: _o, ext: _e, ...material } = priv;
  return {
    key: { key: pair.privateKey, kid, alg },
    publicJwk: { ...publicPart(priv), kid, alg, use: "sig" },
    privateJwk: { ...material, kid, alg },
  };
}

/** A private JWK as a SigningKey. kid and alg default to the JWK's own, then to its thumbprint and curve. */
export async function importSigningKey(privateJwk: JsonWebKey & { kid?: string; alg?: string }, options: { kid?: string; alg?: JwtAlg } = {}): Promise<SigningKey> {
  if (privateJwk.d === undefined) throw new TypeError("a private JWK (with d) is required");
  const alg = options.alg ?? jwkAlg(privateJwk);
  if (alg === undefined) throw new TypeError("unsupported key: only Ed25519 (EdDSA) and P-256 (ES256)");
  const { key } = await importJwk({ ...privateJwk, alg }, "sign");
  return { key, alg, kid: options.kid ?? privateJwk.kid ?? (await jwkThumbprint(privateJwk)) };
}

/** The public JWK of a private one, for registration. */
export async function publicJwkOf(privateJwk: JsonWebKey & { kid?: string; alg?: string }): Promise<SigningPublicJwk> {
  const key = await importSigningKey(privateJwk);
  return { ...publicPart(privateJwk), kid: key.kid, alg: key.alg, use: "sig" };
}
