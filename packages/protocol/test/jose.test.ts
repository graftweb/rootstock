import { describe, expect, it } from "vitest";
import { base64urlDecode, base64urlEncode, decodeJwt, importJwk, isJwt, jwkAlg, signJwt, verifyJwtSignature } from "../src/jose.js";

async function pair(alg: "EdDSA" | "ES256") {
  const params = alg === "EdDSA" ? { name: "Ed25519" } : { name: "ECDSA", namedCurve: "P-256" };
  const k = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", k.privateKey), pub: await crypto.subtle.exportKey("jwk", k.publicKey) };
}

describe("base64url", () => {
  it("round-trips every length", () => {
    for (let n = 0; n < 40; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
      const s = base64urlEncode(bytes);
      expect(s).not.toMatch(/[+/=]/);
      expect(base64urlDecode(s)).toEqual(bytes);
    }
  });
  it("rejects other alphabets", () => {
    expect(() => base64urlDecode("a+b/")).toThrow();
  });
});

describe("jws", () => {
  for (const alg of ["EdDSA", "ES256"] as const) {
    it(`signs and verifies ${alg}`, async () => {
      const { priv, pub } = await pair(alg);
      expect(jwkAlg(pub)).toBe(alg);
      const { key } = await importJwk(priv, "sign");
      const token = await signJwt({ alg, kid: "k1", typ: "JWT" }, { sub: "u1", n: 1 }, key);
      expect(isJwt(token)).toBe(true);
      const jwt = decodeJwt(token);
      expect(jwt.header).toEqual({ alg, kid: "k1", typ: "JWT" });
      expect(jwt.payload).toEqual({ sub: "u1", n: 1 });
      const { key: vk } = await importJwk({ ...pub, kid: "k1", alg, use: "sig" }, "verify");
      expect(await verifyJwtSignature(jwt, vk)).toBe(true);
      const [h, p, s] = token.split(".");
      const forged = decodeJwt(`${h}.${base64urlEncode(new TextEncoder().encode('{"sub":"u2","n":1}'))}.${s}`);
      expect(await verifyJwtSignature(forged, vk)).toBe(false);
      void p;
    });
  }
  it("refuses alg none and unknown keys", async () => {
    const none = base64urlEncode(new TextEncoder().encode('{"alg":"none"}')) + "." + base64urlEncode(new TextEncoder().encode("{}")) + ".";
    expect(() => decodeJwt(none)).toThrow();
    expect(() => decodeJwt("a.b")).toThrow();
    expect(jwkAlg({ kty: "RSA" })).toBeUndefined();
    expect(jwkAlg({ kty: "OKP", crv: "Ed25519", alg: "HS256" })).toBeUndefined();
  });
});
