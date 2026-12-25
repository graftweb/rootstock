import { describe, expect, it } from "vitest";
import { decodeJwt, importJwk, verifyJwtSignature } from "@graftweb/rootstock-protocol";
import { createAdminClient, createTokenClient, generateSigningKey, importSigningKey, jwkThumbprint, publicJwkOf, RootstockApiError, signAdminJwt, signAssertion } from "../src/index.js";

describe("keys", () => {
  for (const alg of ["EdDSA", "ES256"] as const) {
    it(`generates, exports and re-imports ${alg} keys`, async () => {
      const { key, publicJwk, privateJwk } = await generateSigningKey(alg);
      expect(publicJwk).toMatchObject({ alg, use: "sig", kid: key.kid });
      expect(publicJwk).not.toHaveProperty("d");
      expect(privateJwk.d).toBeDefined();
      expect(key.kid).toBe(await jwkThumbprint(publicJwk));
      const again = await importSigningKey(privateJwk);
      expect(again).toMatchObject({ kid: key.kid, alg });
      expect(await publicJwkOf(privateJwk)).toEqual(publicJwk);
      const jwt = decodeJwt(await signAssertion(again, { issuer: "https://h", sub: "u" }));
      expect(await verifyJwtSignature(jwt, (await importJwk(publicJwk, "verify")).key)).toBe(true);
    });
  }
  it("refuses public keys for signing", async () => {
    const { publicJwk } = await generateSigningKey();
    await expect(importSigningKey(publicJwk)).rejects.toThrow();
  });
});

describe("assertions", () => {
  it("carries the fields Rootstock reads", async () => {
    const { key } = await generateSigningKey();
    const now = Date.UTC(2026, 0, 1);
    const jwt = decodeJwt(await signAssertion(key, { issuer: "https://h", sub: "u1", azp: "com.a.b", via: "graft", scope: "read", claims: { r: 1 }, target: "com.a.b", ttlSeconds: 120, now }));
    expect(jwt.header).toEqual({ alg: "EdDSA", kid: key.kid, typ: "JWT" });
    expect(jwt.payload).toMatchObject({ iss: "https://h", aud: "rootstock", sub: "u1", azp: "com.a.b", via: "graft", scope: "read", claims: { r: 1 }, target: "com.a.b", iat: now / 1000, exp: now / 1000 + 120 });
    expect(typeof jwt.payload.jti).toBe("string");
    expect(decodeJwt(await signAssertion(key, { issuer: "https://h" })).payload).not.toHaveProperty("sub");
    await expect(signAssertion(key, { issuer: "x", ttlSeconds: 301 })).rejects.toThrow(RangeError);
  });
  it("signs admin JWTs with iss = sub = tenant", async () => {
    const { key } = await generateSigningKey();
    const p = decodeJwt(await signAdminJwt(key, { tenantId: "acme", url: "https://rs.test/" })).payload;
    expect(p).toMatchObject({ iss: "acme", sub: "acme", aud: "https://rs.test" });
  });
});

describe("token client", () => {
  it("caches until 30 s before expiry and does not cache failures", async () => {
    const { key } = await generateSigningKey();
    let now = 1_000_000;
    let calls = 0;
    let fail = false;
    const fetcher = (async (url: string, init: RequestInit) => {
      calls++;
      expect(url).toBe("https://rs.test/v1/token");
      const form = new URLSearchParams(String(init.body));
      expect(form.get("audience")).toBe("app:com.a.b");
      if (fail) return Response.json({ error: { code: "E_FORBIDDEN", message: "no" } }, { status: 403 });
      return Response.json({ access_token: "t" + calls, token_type: "Bearer", issued_token_type: "urn:ietf:params:oauth:token-type:access_token", expires_in: 300, scope: "read" });
    }) as unknown as typeof fetch;
    const client = createTokenClient({ url: "https://rs.test/", issuer: "https://h", key, fetch: fetcher, now: () => now });
    expect((await client.exchange({ app: "com.a.b", userId: "u" })).access_token).toBe("t1");
    expect((await client.exchange({ app: "com.a.b", userId: "u" })).access_token).toBe("t1");
    expect((await client.exchange({ app: "com.a.b", userId: "v" })).access_token).toBe("t2");
    now += 271_000;
    expect((await client.exchange({ app: "com.a.b", userId: "u" })).access_token).toBe("t3");
    client.clear("u");
    fail = true;
    const err = await client.exchange({ app: "com.a.b", userId: "u" }).catch((e) => e);
    expect(err).toBeInstanceOf(RootstockApiError);
    expect(err).toMatchObject({ code: "E_FORBIDDEN", httpStatus: 403 });
    fail = false;
    expect((await client.exchange({ app: "com.a.b", userId: "u" })).access_token).toBe("t5");
  });
});

describe("admin client", () => {
  it("sends the credentials, If-Match and JSON", async () => {
    const seen: { method: string; url: string; headers: Headers; body?: string }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push({ method: init.method!, url, headers: new Headers(init.headers), ...(typeof init.body === "string" ? { body: init.body } : {}) });
      if (url.endsWith("/grant") && init.method === "GET") return Response.json({ error: { code: "E_NOT_FOUND", message: "none" } }, { status: 404 });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const admin = createAdminClient({ url: "https://rs.test", tenantId: "acme", apiKey: "k", fetch: fetcher });
    expect(await admin.getGrant("com.a.b")).toBeUndefined();
    await admin.putGrant("com.a.b", { appPermissions: [], delegable: [], offline: false }, { ifMatch: 3 });
    await admin.putConsent("user/1", "com.a.b", { scopes: [], offline: true });
    await admin.revokeUser("u");
    expect(seen.map((s) => s.method + " " + s.url)).toEqual([
      "GET https://rs.test/v1/apps/com.a.b/grant",
      "PUT https://rs.test/v1/apps/com.a.b/grant",
      "PUT https://rs.test/v1/users/user%2F1/consents/com.a.b",
      "POST https://rs.test/v1/users/u/revoke",
    ]);
    expect(seen[1]!.headers.get("if-match")).toBe('"3"');
    expect(seen[1]!.headers.get("authorization")).toBe("Bearer k");
    expect(JSON.parse(seen[1]!.body!)).toEqual({ appPermissions: [], delegable: [], offline: false });
  });
});
