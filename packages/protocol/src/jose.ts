/*
 * Minimal JWS (compact) signing and verification with WebCrypto, for EdDSA (Ed25519) and ES256.
 * No dependencies: the same code runs on workerd, Cloudflare, Node, Deno and browsers.
 */

export type JwtAlg = "EdDSA" | "ES256";

export interface JwtHeader {
  alg: JwtAlg;
  kid?: string;
  typ?: string;
}

export interface DecodedJwt {
  header: JwtHeader;
  payload: Record<string, unknown>;
  /** The bytes the signature covers: base64url(header) "." base64url(payload). */
  signingInput: Uint8Array<ArrayBuffer>;
  signature: Uint8Array<ArrayBuffer>;
}

/** A JWK with the fields JWKS entries carry. */
export interface PublicJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

export const JWT_ALGS: readonly JwtAlg[] = ["EdDSA", "ES256"];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlDecode(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new TypeError("not base64url");
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

type AlgParams = { name: string; namedCurve?: string; hash?: string };

function algorithm(alg: JwtAlg): { import: AlgParams; sign: AlgParams } {
  return alg === "ES256"
    ? { import: { name: "ECDSA", namedCurve: "P-256" }, sign: { name: "ECDSA", hash: "SHA-256" } }
    : { import: { name: "Ed25519" }, sign: { name: "Ed25519" } };
}

/** The JWS algorithm of a JWK: its alg when set, otherwise from kty/crv. Undefined for keys Rootstock does not accept. */
export function jwkAlg(jwk: PublicJwk): JwtAlg | undefined {
  const byCurve = jwk.kty === "OKP" && jwk.crv === "Ed25519" ? "EdDSA" : jwk.kty === "EC" && jwk.crv === "P-256" ? "ES256" : undefined;
  if (jwk.alg === undefined) return byCurve;
  // "Ed25519" is the fully specified name of EdDSA over Ed25519 (some runtimes export it).
  const alg = jwk.alg === "Ed25519" ? "EdDSA" : jwk.alg;
  return alg === byCurve ? byCurve : undefined;
}

/** Import a public or private JWK for verify or sign. */
export async function importJwk(jwk: PublicJwk, usage: "sign" | "verify"): Promise<{ key: CryptoKey; alg: JwtAlg }> {
  const alg = jwkAlg(jwk);
  if (alg === undefined) throw new TypeError("unsupported key: only Ed25519 (EdDSA) and P-256 (ES256)");
  const { alg: _alg, kid: _kid, use: _use, key_ops: _ops, ...material } = jwk;
  const key = await crypto.subtle.importKey("jwk", material, algorithm(alg).import, true, [usage]);
  return { key, alg };
}

export async function signJwt(header: JwtHeader, payload: object, key: CryptoKey): Promise<string> {
  const input = base64urlEncode(encoder.encode(JSON.stringify(header))) + "." + base64urlEncode(encoder.encode(JSON.stringify(payload)));
  const signature = new Uint8Array(await crypto.subtle.sign(algorithm(header.alg).sign, key, encoder.encode(input)));
  return input + "." + base64urlEncode(signature);
}

/** Split and parse a compact JWS without verifying it. Throws TypeError when malformed or the alg is not accepted. */
export function decodeJwt(token: string): DecodedJwt {
  const parts = token.split(".");
  if (parts.length !== 3) throw new TypeError("not a compact JWS");
  const [h, p, s] = parts as [string, string, string];
  const header = JSON.parse(decoder.decode(base64urlDecode(h))) as JwtHeader;
  const payload = JSON.parse(decoder.decode(base64urlDecode(p))) as Record<string, unknown>;
  if (typeof header !== "object" || header === null || !(JWT_ALGS as readonly string[]).includes(header.alg)) throw new TypeError("unsupported alg");
  // RFC 7515 §4.1.11: no extensions are understood, so any critical header parameter must be refused.
  if ("crit" in header) throw new TypeError("unsupported critical header");
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new TypeError("payload is not an object");
  return { header, payload, signingInput: encoder.encode(h + "." + p), signature: base64urlDecode(s) };
}

export async function verifyJwtSignature(jwt: DecodedJwt, key: CryptoKey): Promise<boolean> {
  return crypto.subtle.verify(algorithm(jwt.header.alg).sign, key, jwt.signature, jwt.signingInput);
}

/** True when the string looks like a compact JWS (three base64url parts). */
export function isJwt(token: string): boolean {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);
}
