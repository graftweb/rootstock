import * as jose from "jose";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { base64urlDecode, base64urlEncode, decodeJwt, importJwk, signJwt, verifyJwtSignature, type DecodedJwt, type JwtAlg } from "../src/jose.js";

/*
 * The JOSE subset against the RFC test vectors and against the jose library (a dev dependency only):
 * what one signs, the other verifies, both ways, and both refuse the same tampering.
 */

const enc = new TextEncoder();

/** RFC 8037 A.1 (Ed25519 key), A.3 (its RFC 7638 thumbprint) and A.4 (the JWS). */
const RFC8037 = {
  jwk: { kty: "OKP", crv: "Ed25519", d: "nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" },
  thumbprint: "kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k",
  jws: "eyJhbGciOiJFZERTQSJ9.RXhhbXBsZSBvZiBFZDI1NTE5IHNpZ25pbmc.hgyY0il_MGCjP0JzlnLWG1PPOt7-09PGcvMg3AIbQR6dWbhijcNR4ki4iylGjg5BhVsPt9g7sVvpAr_MuM0KAg",
};

/** RFC 7515 A.3: ES256. */
const RFC7515 = {
  jwk: { kty: "EC", crv: "P-256", x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU", y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0", d: "jpsQnnGQmL-YBIffH1136cspYG6-0iY7X1fCE9-E9LI" },
  jws: "eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ.DtEhU3ljbEg8L38VWAfUAqOyKAM6-Xx-F4GawxaepmXFCgfTjDxw5djxLa8ISlSApmWQxfKTUJqPP3-Kg6NU1Q",
};

/** A compact JWS as DecodedJwt without parsing the payload (the RFC 8037 payload is not JSON). */
function parts(token: string, alg: JwtAlg): DecodedJwt {
  const [h, p, s] = token.split(".") as [string, string, string];
  return { header: { alg }, payload: {}, signingInput: enc.encode(h + "." + p), signature: base64urlDecode(s) };
}

const publicOf = ({ d: _d, ...pub }: Record<string, string>) => pub;

async function keyPair(alg: JwtAlg) {
  const params = alg === "EdDSA" ? { name: "Ed25519" } : { name: "ECDSA", namedCurve: "P-256" };
  const k = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: (await crypto.subtle.exportKey("jwk", k.privateKey)) as Record<string, string>, pub: (await crypto.subtle.exportKey("jwk", k.publicKey)) as Record<string, string> };
}

describe("RFC test vectors", () => {
  it("verifies RFC 8037 A.4 and reproduces its deterministic Ed25519 signature", async () => {
    const { key: verify } = await importJwk(publicOf(RFC8037.jwk), "verify");
    expect(await verifyJwtSignature(parts(RFC8037.jws, "EdDSA"), verify)).toBe(true);
    const { key: sign } = await importJwk(RFC8037.jwk, "sign");
    const [h, p, s] = RFC8037.jws.split(".");
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, sign, enc.encode(h + "." + p)));
    expect(base64urlEncode(signature)).toBe(s);
    expect(await jose.calculateJwkThumbprint(publicOf(RFC8037.jwk) as jose.JWK)).toBe(RFC8037.thumbprint);
  });

  it("verifies RFC 7515 A.3 (ES256) and its payload", async () => {
    const { key } = await importJwk(publicOf(RFC7515.jwk), "verify");
    const jwt = decodeJwt(RFC7515.jws);
    expect(jwt.payload).toEqual({ iss: "joe", exp: 1300819380, "http://example.com/is_root": true });
    expect(await verifyJwtSignature(jwt, key)).toBe(true);
    const tampered = parts(RFC7515.jws, "ES256");
    tampered.signature[0]! ^= 1;
    expect(await verifyJwtSignature(tampered, key)).toBe(false);
  });
});

describe("against the jose library", () => {
  for (const alg of ["EdDSA", "ES256"] as const) {
    it(alg + ": jose verifies ours and we verify jose's", async () => {
      const { priv, pub } = await keyPair(alg);
      const claims = fc.dictionary(fc.string({ minLength: 1, maxLength: 8 }), fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null)), { maxKeys: 5 });
      await fc.assert(
        fc.asyncProperty(claims, fc.option(fc.string({ minLength: 1, maxLength: 16 }), { nil: undefined }), async (payload, kid) => {
          const ours = await signJwt({ alg, ...(kid !== undefined ? { kid } : {}) }, payload, (await importJwk(priv, "sign")).key);
          const verified = await jose.compactVerify(ours, await jose.importJWK(pub as jose.JWK, alg));
          expect(JSON.parse(new TextDecoder().decode(verified.payload))).toEqual(payload);
          const theirs = await new jose.CompactSign(enc.encode(JSON.stringify(payload)))
            .setProtectedHeader({ alg, ...(kid !== undefined ? { kid } : {}) })
            .sign(await jose.importJWK(priv as jose.JWK, alg));
          const jwt = decodeJwt(theirs);
          expect(jwt.payload).toEqual(payload);
          expect(await verifyJwtSignature(jwt, (await importJwk(pub, "verify")).key)).toBe(true);
        }),
        { numRuns: 25 },
      );
    });

    it(alg + ": both refuse a token changed in any one byte", async () => {
      const { priv, pub } = await keyPair(alg);
      const token = await signJwt({ alg }, { sub: "u1", scope: "*" }, (await importJwk(priv, "sign")).key);
      const verifyKey = (await importJwk(pub, "verify")).key;
      const joseKey = await jose.importJWK(pub as jose.JWK, alg);
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      await fc.assert(
        fc.asyncProperty(fc.nat({ max: token.length - 1 }), fc.constantFrom(...alphabet), async (i, c) => {
          if (token[i] === "." || token[i] === c) return;
          const changed = token.slice(0, i) + c + token.slice(i + 1);
          let ours = false;
          try {
            ours = await verifyJwtSignature(decodeJwt(changed), verifyKey);
          } catch {
            ours = false;
          }
          const theirs = await jose.compactVerify(changed, joseKey).then(
            () => true,
            () => false,
          );
          // A change in the unused low bits of the last base64url character decodes to the same bytes: both accept it.
          expect(ours).toBe(theirs);
        }),
        { numRuns: 200 },
      );
    });
  }
});

describe("decoding", () => {
  it("never throws anything but TypeError or SyntaxError on arbitrary input", () => {
    const b64 = (s: string) => base64urlEncode(enc.encode(s));
    const json = fc.oneof(fc.json(), fc.string());
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.tuple(json, json, fc.string()).map(([h, p, s]) => b64(h) + "." + b64(p) + "." + s),
        ),
        (token) => {
          try {
            decodeJwt(token);
          } catch (e) {
            expect(e instanceof TypeError || e instanceof SyntaxError || (e as Error).name === "InvalidCharacterError").toBe(true);
          }
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("refuses critical header parameters it does not understand (RFC 7515 §4.1.11)", async () => {
    const { priv } = await keyPair("EdDSA");
    const token = await new jose.CompactSign(enc.encode("{}")).setProtectedHeader({ alg: "EdDSA", crit: ["b64"], b64: true }).sign(await jose.importJWK(priv as jose.JWK, "EdDSA"));
    expect(() => decodeJwt(token)).toThrow(TypeError);
  });
});
