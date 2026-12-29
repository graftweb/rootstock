import { describe, expect, it } from "vitest";
import { MAX_HOST_API_BYTES, RootstockError, decodeJwt, importJwk, signJwt, verifyJwtSignature } from "@graftweb/rootstock-protocol";
import type { AccessTokenClaims, AppGrant, Principal } from "@graftweb/rootstock-protocol";
import { AuthImpl } from "../../src/auth/auth.js";
import { ISSUER, URL_BASE, errorCode, hostKey, manifests, memoryBackend, setup, testEnv } from "./helpers.js";

const crmGrant = {
  app: [{ resource: "app:com.acme.mail", access: ["send"] }, { resource: "host:profile.read", access: ["call"] }, { resource: "public:/webhooks/", access: ["anonymous"] }],
  delegate: [{ resource: "app:com.acme.mail", access: ["send", "outbox.read"] }, { resource: "host:*", access: ["call"] }],
  offline: true,
};

describe("tenant registration", () => {
  it("needs the operator key and a unique issuer", async () => {
    const s = await setup();
    expect((await s.call("GET", "/v1/tenants/acme")).status).toBe(401);
    const t = await (await s.call("GET", "/v1/tenants/acme", { token: "op-key" })).json();
    expect(t).toMatchObject({ tenantId: "acme", issuer: ISSUER, hostUrl: "https://erp.acme.test/api", policy: { accessTokenTtlSeconds: 300 } });
    const other = await s.call("PUT", "/v1/tenants/other", { token: "op-key", body: { issuer: ISSUER, jwks: { keys: [s.host.publicJwk] } } });
    expect(other.status).toBe(409);
    const bad = await s.call("PUT", "/v1/tenants/other", { token: "op-key", body: { issuer: "x", jwks: { keys: [s.host.publicJwk] }, jwksUri: "https://x/jwks" } });
    expect(bad.status).toBe(400);
    const priv = await s.call("PUT", "/v1/tenants/other", { token: "op-key", body: { issuer: "x", jwks: { keys: [{ ...s.host.publicJwk, d: "secret" }] } } });
    expect(priv.status).toBe(400);
    expect((await s.call("PUT", "/v1/tenants/Bad_Id", { token: "op-key", body: { issuer: "y", jwksUri: "https://y/jwks" } })).status).toBe(400);
  });

  it("does not create the objects of a tenant that is not registered when asked about it", async () => {
    const s = await setup();
    for (const method of ["GET", "DELETE"]) expect((await s.call(method, "/v1/tenants/ghost", { token: "op-key" })).status).toBe(404);
    expect(s.backend.states.has("ghost")).toBe(false);
  });

  it("keeps a location hint the operator gives, and tells control", async () => {
    const s = await setup();
    const placed: unknown[] = [];
    (s.auth as unknown as { tenantPlaced: (t: string, l: unknown) => Promise<void> }).tenantPlaced = async (t, l) => void placed.push([t, l]);
    const body = (location: unknown) => ({ issuer: ISSUER, jwks: { keys: [s.host.publicJwk] }, location });
    for (const bad of [{ hint: "mars" }, { hint: "weur", jurisdiction: "eu" }, "weur"]) expect((await s.call("PUT", "/v1/tenants/acme", { token: "op-key", body: body(bad) })).status).toBe(400);
    const put = await s.call("PUT", "/v1/tenants/acme", { token: "op-key", body: body({ hint: "weur" }) });
    expect(await put.json()).toMatchObject({ location: { hint: "weur" } });
    expect(await (await s.call("GET", "/v1/tenants/acme", { token: "op-key" })).json()).toMatchObject({ location: { hint: "weur" } });
    expect(placed).toEqual([["acme", { hint: "weur" }]]);
  });
  it("re-registering with a new issuer frees the old one; delete frees it too", async () => {
    const s = await setup();
    await s.call("PUT", "/v1/tenants/acme", { token: "op-key", body: { issuer: "https://new.acme.test", jwks: { keys: [s.host.publicJwk] } } });
    expect((await s.call("PUT", "/v1/tenants/other", { token: "op-key", body: { issuer: ISSUER, jwks: { keys: [s.host.publicJwk] } } })).status).toBe(200);
    expect((await s.call("DELETE", "/v1/tenants/other", { token: "op-key" })).status).toBe(204);
    expect((await s.call("GET", "/v1/tenants/other", { token: "op-key" })).status).toBe(404);
    expect(await s.backend.platform().tenantByIssuer(ISSUER)).toBeUndefined();
  });
});

describe("token exchange", () => {
  it("reads an issuer's tenant once per isolate, and follows an issuer that moved to another tenant", async () => {
    const s = await setup();
    const platform = s.backend.platform;
    let lookups = 0;
    s.backend.platform = () => {
      const p = platform();
      return new Proxy(p, { get: (t, m: string) => (m === "tenantByIssuer" && lookups++, t[m as keyof typeof t]) });
    };
    await s.token({ sub: "u1" }, "com.acme.crm");
    await s.token({ sub: "u2" }, "com.acme.crm");
    expect(lookups).toBe(1);
    // The issuer moves: this isolate still maps it to acme, finds that acme has another issuer now, and reads it again.
    await s.call("PUT", "/v1/tenants/acme", { token: "op-key", body: { issuer: "https://new.acme.test", jwks: { keys: [s.host.publicJwk] } } });
    expect((await s.call("PUT", "/v1/tenants/other", { token: "op-key", body: { issuer: ISSUER, jwks: { keys: [s.host.publicJwk] } } })).status).toBe(200);
    const tok = await s.token({ sub: "u1" }, "com.acme.crm");
    expect(decodeJwt(tok).payload.tnt).toBe("other");
    expect(lookups).toBe(2);
    // A deleted tenant's issuer is read again (and found to be gone); an unknown issuer is not remembered.
    await s.call("DELETE", "/v1/tenants/other", { token: "op-key" });
    for (let i = 0; i < 2; i++) expect((await s.exchange({ sub: "u1" }, "com.acme.crm")).status).toBe(400);
    expect(lookups).toBe(4);
  });

  it("issues a token for the app's own front end through a Graft host", async () => {
    const s = await setup();
    const res = await s.exchange({ sub: "u1", azp: "com.acme.crm", via: "graft", claims: { roles: ["sales"] } }, "com.acme.crm");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access_token: string; scope: string; expires_in: number; token_type: string };
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 300, scope: "contacts.read contacts.write status.read" });
    const c = decodeJwt(body.access_token);
    expect(c.header.typ).toBe("at+jwt");
    expect(c.payload).toMatchObject({ iss: URL_BASE, aud: "app:com.acme.crm", tnt: "acme", sub: "u1", azp: "com.acme.crm", via: "graft", scope: "*" });
    const p = await s.authenticate(body.access_token, "com.acme.crm");
    expect(p).toMatchObject({ tenantId: "acme", kind: "client", appId: "com.acme.crm", userId: "u1", via: "graft", scopes: ["contacts.read", "contacts.write", "status.read"], claims: { roles: ["sales"] }, ceiling: ["*"] });
  });

  it("narrows by the user's ceiling and by the requested scope", async () => {
    const s = await setup();
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "contacts.read contacts.write app:com.acme.mail:send" }, "com.acme.crm", "contacts.read");
    expect((await s.authenticate(tok, "com.acme.crm")).scopes).toEqual(["contacts.read"]);
    expect(decodeJwt(tok).payload.scope).toBe("app:com.acme.crm:contacts.read");
  });

  it("refuses bad assertions", async () => {
    const s = await setup();
    const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
    const form = (subject: string, audience = "app:com.acme.crm") =>
      new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: subject, subject_token_type: "urn:ietf:params:oauth:token-type:jwt", audience }).toString();
    const post = (body: string) => s.call("POST", "/v1/token", { body, headers: { "content-type": "application/x-www-form-urlencoded" } });
    // replay
    const a = await s.assertion({ sub: "u1" });
    expect((await post(form(a))).status).toBe(200);
    expect(await code(await post(form(a)))).toBe("E_ASSERTION_INVALID");
    // too long
    const iat = Math.floor(s.clock.now() / 1000);
    expect(await code(await post(form(await s.assertion({ sub: "u1", iat, exp: iat + 301 }))))).toBe("E_ASSERTION_INVALID");
    // expired
    expect(await code(await post(form(await s.assertion({ sub: "u1", iat: iat - 400, exp: iat - 100 }))))).toBe("E_ASSERTION_INVALID");
    // wrong key
    const other = await hostKey();
    const forged = await signJwt({ alg: "EdDSA", kid: "h1" }, { iss: ISSUER, aud: "rootstock", sub: "u1", iat, exp: iat + 60, jti: "f1", scope: "*" }, other.privateKey);
    expect(await code(await post(form(forged)))).toBe("E_ASSERTION_INVALID");
    // unknown issuer, wrong aud, bound to another target
    expect(await code(await post(form(await s.assertion({ sub: "u1", iss: "https://evil.test" }))))).toBe("E_ASSERTION_INVALID");
    expect(await code(await post(form(await s.assertion({ sub: "u1", aud: "someone-else" }))))).toBe("E_ASSERTION_INVALID");
    expect(await code(await post(form(await s.assertion({ sub: "u1", target: "com.acme.mail" }))))).toBe("E_ASSERTION_INVALID");
    // request shape
    expect(await code(await post(form(await s.assertion({ sub: "u1" }), "com.acme.crm")))).toBe("E_REQUEST_INVALID");
    expect(await code(await post("grant_type=password"))).toBe("E_REQUEST_INVALID");
    expect(await code(await post(form("not-a-jwt")))).toBe("E_ASSERTION_INVALID");
    // no deployment
    expect(await code(await post(form(await s.assertion({ sub: "u1" }), "app:com.acme.none")))).toBe("E_NO_DEPLOYMENT");
  });

  it("another app's front end needs a delegable grant; revoking it applies to live tokens", async () => {
    const s = await setup();
    const denied = await s.exchange({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.mail");
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("E_SCOPE_NOT_GRANTED");
    expect((await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant)).status).toBe(200);
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.mail");
    const p = await s.authenticate(tok, "com.acme.mail");
    expect(p).toMatchObject({ kind: "client", appId: "com.acme.crm", scopes: ["send", "outbox.read"] });
    expect(p.grantId).toBeDefined();
    expect((await s.admin("DELETE", "/v1/apps/com.acme.crm/grant")).status).toBe(204);
    expect(await errorCode(s.authenticate(tok, "com.acme.mail"))).toBe("E_SCOPE_NOT_GRANTED");
  });

  it("the host backend acting for a user is user-delegated", async () => {
    const s = await setup();
    const tok = await s.token({ sub: "u1" }, "com.acme.crm");
    expect(decodeJwt(tok).payload.act).toEqual({ sub: "host" });
    const p = await s.authenticate(tok, "com.acme.crm");
    expect(p).toMatchObject({ kind: "user-delegated", userId: "u1", scopes: ["contacts.read", "contacts.write", "status.read"] });
    expect(p.appId).toBeUndefined();
    expect(p.via).toBeUndefined();
  });

  it("anonymous clients only when the policy allows, with anonymous scopes only", async () => {
    const s = await setup();
    const denied = await s.exchange({ via: "direct" }, "com.acme.crm");
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("E_FORBIDDEN");
    expect((await s.admin("PUT", "/v1/policy", { allowAnonymousClients: true })).status).toBe(200);
    const tok = await s.token({ via: "direct" }, "com.acme.crm");
    const p = await s.authenticate(tok, "com.acme.crm");
    expect(p).toMatchObject({ kind: "client", scopes: ["status.read"], via: "direct" });
    expect(p.userId).toBeUndefined();
  });

  it("policy: direct clients and clients without a source app can be refused", async () => {
    const s = await setup({ policy: { allowDirectClients: false, allowClientsWithoutApp: false } });
    const code = async (claims: Record<string, unknown>) => (((await (await s.exchange(claims, "com.acme.crm")).json()) as { error?: { code: string } }).error?.code ?? "ok");
    expect(await code({ sub: "u1", azp: "com.acme.crm" })).toBe("E_FORBIDDEN");
    expect(await code({ sub: "u1", via: "graft" })).toBe("E_FORBIDDEN");
    expect(await code({ sub: "u1", azp: "com.acme.crm", via: "graft" })).toBe("ok");
    expect(await code({ sub: "u1" })).toBe("ok");
  });

  it("requireConsentForClient intersects with the user's consent for the source app", async () => {
    const s = await setup({ policy: { requireConsentForClient: true } });
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    const bad = await s.exchange({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.mail");
    expect(bad.status).toBe(403);
    await s.admin("PUT", "/v1/users/u1/consents/com.acme.crm", { scopes: [{ resource: "app:com.acme.mail", access: ["outbox.read"] }], offline: false });
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.mail");
    expect((await s.authenticate(tok, "com.acme.mail")).scopes).toEqual(["outbox.read"]);
    // the app's own front end needs no consent
    expect((await s.authenticate(await s.token({ sub: "u1", azp: "com.acme.mail", via: "graft" }, "com.acme.mail"), "com.acme.mail")).scopes).toEqual(["send", "outbox.read"]);
  });
});

describe("authenticate", () => {
  it("rejects tokens for another app, another tenant, expired or revoked", async () => {
    const s = await setup();
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.crm");
    expect(await errorCode(s.authenticate(tok, "com.acme.mail"))).toBe("E_TOKEN_INVALID");
    const req = new Request(URL_BASE + "/other/com.acme.crm/", { headers: { authorization: "Bearer " + tok } });
    expect(await errorCode(s.auth.authenticate(req, { tenantId: "other", appId: "com.acme.crm", path: "/" }, manifests["com.acme.crm"]!))).toBe("E_TOKEN_INVALID");
    s.clock.advance(1000);
    await s.admin("POST", "/v1/users/u1/revoke");
    expect(await errorCode(s.authenticate(tok, "com.acme.crm"))).toBe("E_TOKEN_INVALID");
    const fresh = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.crm");
    expect((await s.authenticate(fresh, "com.acme.crm")).userId).toBe("u1");
    s.clock.advance(400_000);
    expect(await errorCode(s.authenticate(fresh, "com.acme.crm"))).toBe("E_TOKEN_INVALID");
  });

  it("a tampered token does not verify", async () => {
    const s = await setup();
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "contacts.read" }, "com.acme.crm");
    const [h, , sig] = tok.split(".");
    const payload = btoa(JSON.stringify({ ...decodeJwt(tok).payload, scope: "*" })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    expect(await errorCode(s.authenticate(`${h}.${payload}.${sig}`, "com.acme.crm"))).toBe("E_TOKEN_INVALID");
  });

  it("tells an expired or revoked token from a wrong one", async () => {
    const s = await setup();
    const reason = async (p: Promise<unknown>) => p.then(() => undefined, (e: RootstockError) => e.detail?.reason);
    const expired = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "contacts.read" }, "com.acme.crm");
    s.clock.advance(2 * 3600_000);
    expect(await reason(s.authenticate(expired, "com.acme.crm"))).toBe("expired");
    const revoked = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "contacts.read" }, "com.acme.crm");
    s.clock.advance(1500);
    expect((await s.admin("POST", "/v1/users/u1/revoke")).status).toBe(200);
    expect(await reason(s.authenticate(revoked, "com.acme.crm"))).toBe("revoked");
    const [h, p] = revoked.split(".");
    expect(await reason(s.authenticate(h + "." + p + ".AAAA", "com.acme.crm"))).toBeUndefined();
  });

  it("serves nothing of a tenant that does not exist, public paths included", async () => {
    const s = await setup();
    const publicPath = (tenantId: string) =>
      s.auth.authenticate(new Request(URL_BASE + "/" + tenantId + "/com.acme.crm/webhooks/pay"), { tenantId, appId: "com.acme.crm", path: "/webhooks/pay" }, manifests["com.acme.crm"]!);
    expect(await errorCode(publicPath("nobody"))).toBe("E_NOT_FOUND");
    expect(await s.auth.hasTenant("nobody")).toBe(false);
    // Named in ROOTSTOCK_ADMIN_KEYS without a registration.
    expect(await s.auth.hasTenant("other")).toBe(true);
    expect((await s.call("PUT", "/v1/tenants/beta", { token: "op-key", body: { issuer: "https://beta.test", jwks: { keys: [s.host.publicJwk] } } })).status).toBe(200);
    expect(await s.auth.hasTenant("beta")).toBe(true);
    expect(await errorCode(publicPath("beta"))).toBe("E_UNAUTHENTICATED");
    expect((await s.call("DELETE", "/v1/tenants/beta", { token: "op-key" })).status).toBe(204);
    expect(await s.auth.hasTenant("beta")).toBe(false);
    expect(await errorCode(publicPath("beta"))).toBe("E_NOT_FOUND");
  });

  it("public paths need the declaration and the grant; other paths need credentials", async () => {
    const s = await setup();
    expect(await errorCode(s.authenticate(undefined, "com.acme.crm", "/webhooks/pay"))).toBe("E_UNAUTHENTICATED");
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    expect(await s.authenticate(undefined, "com.acme.crm", "/webhooks/pay")).toMatchObject({ kind: "anonymous", scopes: [] });
    expect(await errorCode(s.authenticate(undefined, "com.acme.crm", "/contacts"))).toBe("E_UNAUTHENTICATED");
  });

  it("an admin JWT makes a host principal of its own tenant only; a static admin key opens /v1 only", async () => {
    const s = await setup();
    const adminJwt = async (tenant: string, jti: string) => {
      const iat = Math.floor(s.clock.now() / 1000);
      return signJwt({ alg: "EdDSA", kid: "h1" }, { iss: tenant, sub: tenant, aud: URL_BASE, iat, exp: iat + 60, jti }, s.host.privateKey);
    };
    expect(await s.authenticate(await adminJwt("acme", "a1"), "com.acme.crm")).toMatchObject({ kind: "host", scopes: ["*"] });
    expect(await errorCode(s.authenticate("dev-admin-key", "com.acme.crm"))).toBe("E_UNAUTHENTICATED");
    expect(await errorCode(s.authenticate("other-key", "com.acme.crm"))).toBe("E_UNAUTHENTICATED");
    expect(await errorCode(s.authenticate("nope", "com.acme.crm"))).toBe("E_UNAUTHENTICATED");
    // Another tenant's admin JWT: that tenant shares the key here, so the signature checks out but the tenant does not.
    const other = await s.call("PUT", "/v1/tenants/other", { token: "op-key", body: { issuer: "https://other.test", jwks: { keys: [s.host.publicJwk] } } });
    expect(other.status).toBe(200);
    expect(await errorCode(s.authenticate(await adminJwt("other", "o1"), "com.acme.crm"))).toBe("E_TOKEN_INVALID");
  });

  it("an app without declared scopes cannot be reached with a token", async () => {
    const s = await setup();
    const res = await s.exchange({ sub: "u1", azp: "com.acme.dash", via: "graft" }, "com.acme.dash");
    expect(res.status).toBe(403);
  });
});

describe("admin API", () => {
  it("accepts private_key_jwt once per jti", async () => {
    const s = await setup();
    const iat = Math.floor(s.clock.now() / 1000);
    const jwt = await signJwt({ alg: "EdDSA", kid: "h1" }, { iss: "acme", sub: "acme", aud: URL_BASE, iat, exp: iat + 60, jti: "adm1" }, s.host.privateKey);
    expect((await s.call("GET", "/v1/policy", { token: jwt })).status).toBe(200);
    expect((await s.call("GET", "/v1/policy", { token: jwt })).status).toBe(401);
    const wrongAud = await signJwt({ alg: "EdDSA", kid: "h1" }, { iss: "acme", sub: "acme", aud: "https://elsewhere", iat, exp: iat + 60, jti: "adm2" }, s.host.privateKey);
    expect((await s.call("GET", "/v1/policy", { token: wrongAud })).status).toBe(401);
    expect((await s.call("GET", "/v1/policy")).headers.get("www-authenticate")).toBe("Bearer");
  });

  it("accepts a static admin key until its expiry", async () => {
    const now = { t: Date.UTC(2026, 11, 31, 23, 0, 0) };
    const keys = "acme:k-day:2027-01-01, acme:k-time:2026-12-31T23:30:00Z, acme:k:colon:2027-01-01T01:00:00+01:00, acme:k-bad:2026-13-45, acme:k-forever";
    const auth = new AuthImpl(testEnv({ ROOTSTOCK_ADMIN_KEYS: keys }), { backend: memoryBackend(), now: () => now.t });
    const tenantOf = (key: string) => errorCode(auth.admin(new Request(URL_BASE + "/v1/policy", { headers: { authorization: "Bearer " + key } })).then((a) => a.tenantId));
    for (const key of ["k-day", "k-time", "k:colon", "k-forever"]) expect(await tenantOf(key), key).toBe("resolved");
    // An expiry that does not parse never lets the key in; without the expiry the text is not the key either.
    expect(await tenantOf("k-bad")).toBe("E_UNAUTHENTICATED");
    expect(await tenantOf("k-bad:2026-13-45")).toBe("E_UNAUTHENTICATED");
    now.t = Date.UTC(2026, 11, 31, 23, 30, 0);
    expect(await tenantOf("k-time")).toBe("E_UNAUTHENTICATED");
    expect(await tenantOf("k-day")).toBe("resolved");
    now.t = Date.UTC(2027, 0, 1);
    for (const key of ["k-day", "k:colon"]) expect(await tenantOf(key), key).toBe("E_UNAUTHENTICATED");
    expect(await tenantOf("k-forever")).toBe("resolved");
  });

  it("writes grants with If-Match on the revision", async () => {
    const s = await setup();
    const first = await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    const g = (await first.json()) as AppGrant;
    expect(g).toMatchObject({ tenantId: "acme", appId: "com.acme.crm", revision: 1, offline: true });
    expect(first.headers.get("etag")).toBe('"1"');
    expect((await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant)).status).toBe(409);
    expect((await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant, { "if-match": '"2"' })).status).toBe(409);
    const second = (await (await s.admin("PUT", "/v1/apps/com.acme.crm/grant", { ...crmGrant, note: "ok" }, { "if-match": '"1"' })).json()) as AppGrant;
    expect(second).toMatchObject({ revision: 2, grantId: g.grantId, note: "ok" });
    expect((await s.admin("PUT", "/v1/apps/com.acme.crm/grant", { app: "all" }, { "if-match": "2" })).status).toBe(400);
    expect((await s.admin("PUT", "/v1/apps/Not%20An%20App/grant", crmGrant)).status).toBe(400);
    expect(await s.auth.appPermissions("acme", "com.acme.crm")).toEqual(crmGrant.app);
    expect(await s.auth.appPermissions("acme", "com.acme.mail")).toEqual([]);
  });

  it("lists every grant's permissions on shared infra resources", async () => {
    const s = await setup();
    const shared = { resource: "infra:kv:acme.crm/contacts", access: ["r", "w"] };
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", { ...crmGrant, app: [...crmGrant.app, shared] });
    await s.admin("PUT", "/v1/apps/com.acme.mail/grant", { app: [{ ...shared, access: ["r"] }], delegate: [], offline: false });
    expect(await s.auth.infraGrants("acme")).toEqual([
      { appId: "com.acme.crm", ...shared },
      { appId: "com.acme.mail", resource: shared.resource, access: ["r"] },
    ]);
  });

  it("reports auth requests against the grant", async () => {
    const s = await setup();
    const r = (await (await s.admin("GET", "/v1/apps/com.acme.crm/auth-requests")).json()) as { missing: { app: unknown[]; offline: boolean; public: string[] } };
    expect(r.missing).toMatchObject({ app: [{ resource: "app:com.acme.mail", access: ["send"] }], offline: true, public: ["/webhooks/"] });
    expect((await s.admin("GET", "/v1/apps/com.acme.none/auth-requests")).status).toBe(503);
  });

  it("stores consents, host scopes and policy", async () => {
    const s = await setup();
    const c = await (await s.admin("PUT", "/v1/users/user%2F1/consents/com.acme.crm", { scopes: [{ resource: "app:com.acme.mail", access: ["send"] }], offline: true })).json();
    expect(c).toMatchObject({ tenantId: "acme", userId: "user/1", appId: "com.acme.crm", offline: true });
    expect(c).not.toHaveProperty("recordedAt");
    expect((await s.admin("GET", "/v1/users/user%2F1/consents/com.acme.crm")).status).toBe(200);
    expect((await s.admin("DELETE", "/v1/users/user%2F1/consents/com.acme.crm")).status).toBe(204);
    expect((await s.admin("DELETE", "/v1/users/user%2F1/consents/com.acme.crm")).status).toBe(404);
    expect(await (await s.admin("PUT", "/v1/host-scopes", { "profile.read": { description: "Profile" } })).json()).toEqual({ "profile.read": { description: "Profile" } });
    expect((await s.admin("PUT", "/v1/host-scopes", { "bad scope": {} })).status).toBe(400);
    expect((await s.admin("PUT", "/v1/host-scopes", { ok: { principals: ["root"] } })).status).toBe(400);
    expect((await s.admin("PUT", "/v1/policy", { accessTokenTtlSeconds: "long" })).status).toBe(400);
    expect((await s.admin("PUT", "/v1/policy", { nope: true })).status).toBe(400);
    expect(await (await s.admin("PUT", "/v1/policy", { accessTokenTtlSeconds: 60 })).json()).toMatchObject({ accessTokenTtlSeconds: 60, allowDirectClients: true });
    expect((await (await s.exchange({ sub: "u1" }, "com.acme.crm")).json()) as object).toMatchObject({ expires_in: 60 });
  });

  it("stores the host's API description", async () => {
    const s = await setup();
    expect((await s.admin("GET", "/v1/host-api")).status).toBe(404);
    const doc = { openapi: "3.1.0", info: { title: "Host", version: "1" }, paths: { "/profile": { get: { summary: "The user's profile" } } } };
    expect(await (await s.admin("PUT", "/v1/host-api", { format: "openapi", document: doc })).json()).toEqual({ format: "openapi", document: doc });
    expect(await (await s.admin("GET", "/v1/host-api")).json()).toEqual({ format: "openapi", document: doc });
    expect(await (await s.admin("PUT", "/v1/host-api", { format: "markdown", text: "# Host API" })).json()).toEqual({ format: "markdown", text: "# Host API" });
    for (const bad of [{ format: "openapi", document: { paths: {} } }, { format: "markdown", text: " " }, { format: "yaml", text: "a: 1" }, []]) {
      expect((await s.admin("PUT", "/v1/host-api", bad)).status, JSON.stringify(bad)).toBe(400);
    }
    const big = await s.admin("PUT", "/v1/host-api", { format: "markdown", text: "x".repeat(MAX_HOST_API_BYTES) });
    expect(big.status).toBe(400);
    expect(((await big.json()) as { error: { detail: { limit: number } } }).error.detail.limit).toBe(MAX_HOST_API_BYTES);
    expect((await s.admin("DELETE", "/v1/host-api")).status).toBe(204);
    expect((await s.admin("DELETE", "/v1/host-api")).status).toBe(404);
    expect((await s.admin("GET", "/v1/host-api")).status).toBe(404);
  });

  it("leaves other paths alone", async () => {
    const s = await setup();
    const req = new Request(URL_BASE + "/v1/apps/com.acme.crm/deployments");
    expect(await s.auth.handle(req, new URL(req.url))).toBeUndefined();
  });
});

describe("delegation", () => {
  async function withUser() {
    const s = await setup();
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "app:com.acme.crm:* app:com.acme.mail:send host:profile.read", claims: { org: "o1" } }, "com.acme.crm");
    const from = await s.authenticate(tok, "com.acme.crm");
    return { s, from };
  }
  const mail = { appId: "com.acme.mail", manifest: manifests["com.acme.mail"]! };
  const crm = { tenantId: "acme", appId: "com.acme.crm" };

  it("propagates the user by default: ceiling ∩ caller's delegable grant", async () => {
    const { s, from } = await withUser();
    const p = await s.auth.delegate(from, crm, mail, {});
    expect(p).toMatchObject({ kind: "user-delegated", appId: "com.acme.crm", userId: "u1", scopes: ["send"], chain: ["com.acme.crm"], claims: { org: "o1" } });
    expect(p.ceiling).toEqual(from.ceiling);
  });

  it("uses the app's own permissions only when asked, or without a user", async () => {
    const { s, from } = await withUser();
    expect(await s.auth.delegate(from, crm, mail, { as: "app" })).toMatchObject({ kind: "app", appId: "com.acme.crm", scopes: ["send"] });
    const cron = s.auth.appPrincipal("acme", "com.acme.crm", "r1");
    expect(cron).toEqual({ tenantId: "acme", kind: "app", appId: "com.acme.crm", scopes: ["*"], requestId: "r1" });
    expect((await s.auth.delegate(cron, crm, mail, {})).kind).toBe("app");
    const self = await s.auth.delegate(cron, crm, { appId: "com.acme.crm", manifest: manifests["com.acme.crm"]! }, {});
    expect(self.scopes).toEqual(["contacts.read", "admin.reindex"]);
  });

  it("refuses what the caller's grant lacks", async () => {
    const { s } = await withUser();
    const mailCaller = { tenantId: "acme", appId: "com.acme.mail" };
    const tok = await s.token({ sub: "u1", azp: "com.acme.mail", via: "graft" }, "com.acme.mail");
    const from = await s.authenticate(tok, "com.acme.mail");
    expect(await errorCode(s.auth.delegate(from, mailCaller, { appId: "com.acme.crm", manifest: manifests["com.acme.crm"]! }, {}))).toBe("E_SCOPE_NOT_GRANTED");
    expect(await errorCode(s.auth.delegate({ ...from, tenantId: "other" }, mailCaller, mail, {}))).toBe("E_FORBIDDEN");
  });

  it("acts offline only with the offline grant and an unexpired, unrevoked consent", async () => {
    const { s, from } = await withUser();
    const cron = s.auth.appPrincipal("acme", "com.acme.crm", "r2");
    expect(await errorCode(s.auth.delegate(cron, crm, mail, { userId: "u2" }))).toBe("E_CONSENT_REQUIRED");
    await s.admin("PUT", "/v1/users/u2/consents/com.acme.crm", { scopes: [{ resource: "app:com.acme.mail", access: ["outbox.read"] }], offline: true });
    const p = await s.auth.delegate(cron, crm, mail, { userId: "u2" });
    expect(p).toMatchObject({ kind: "user-delegated", userId: "u2", scopes: ["outbox.read"] });
    expect(p.consentId).toBeDefined();
    s.clock.advance(91 * 86_400_000);
    expect(await errorCode(s.auth.delegate(cron, crm, mail, { userId: "u2" }))).toBe("E_CONSENT_REQUIRED");
    await s.admin("PUT", "/v1/users/u2/consents/com.acme.crm", { scopes: [{ resource: "app:com.acme.mail", access: ["*"] }], offline: true, expiresAt: s.clock.now() + 365 * 86_400_000 });
    expect((await s.auth.delegate(cron, crm, mail, { userId: "u2" })).scopes).toEqual(["send", "outbox.read"]);
    s.clock.advance(1000);
    await s.admin("POST", "/v1/users/u2/revoke");
    expect(await errorCode(s.auth.delegate(cron, crm, mail, { userId: "u2" }))).toBe("E_CONSENT_REQUIRED");
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", { ...crmGrant, offline: false }, { "if-match": "1" });
    await s.admin("PUT", "/v1/users/u2/consents/com.acme.crm", { scopes: [{ resource: "app:com.acme.mail", access: ["*"] }], offline: true });
    expect(await errorCode(s.auth.delegate(cron, crm, mail, { userId: "u2" }))).toBe("E_CONSENT_REQUIRED");
    void from;
  });

  it("limits the chain", async () => {
    const { s, from } = await withUser();
    const long: Principal = { ...from, chain: ["a.a.a", "b.b.b", "c.c.c", "d.d.d"] };
    expect(await errorCode(s.auth.delegate(long, crm, mail, {}))).toBe("E_CHAIN_TOO_LONG");
    expect((await s.auth.delegate({ ...from, chain: ["a.a.a", "b.b.b"] }, crm, mail, {})).chain).toEqual(["a.a.a", "b.b.b", "com.acme.crm"]);
  });

  it("issues host tokens the host verifies with the published keys", async () => {
    const { s, from } = await withUser();
    await s.admin("PUT", "/v1/host-scopes", { "profile.read": {}, "orders.write": {} });
    const { token, url } = await s.auth.hostToken(from, crm, {});
    expect(url).toBe("https://erp.acme.test/api");
    const jwt = decodeJwt(token);
    const c = jwt.payload as unknown as AccessTokenClaims;
    expect(c).toMatchObject({ iss: URL_BASE, aud: "host", tnt: "acme", sub: "u1", azp: "com.acme.crm", act: { sub: "app:com.acme.crm" }, scope: "profile.read" });
    const jwks = (await (await s.call("GET", "/.well-known/jwks.json")).json()) as { keys: JsonWebKey[] };
    const key = jwks.keys.find((k) => (k as { kid?: string }).kid === jwt.header.kid)!;
    expect(key).not.toHaveProperty("d");
    expect(await verifyJwtSignature(jwt, (await importJwk(key, "verify")).key)).toBe(true);
    const asApp = decodeJwt((await s.auth.hostToken(from, crm, { as: "app" })).token).payload;
    expect(asApp.scope).toBe("profile.read");
    expect(asApp.sub).toBeUndefined();
  });
});

describe("authorization errors", () => {
  const mail = { appId: "com.acme.mail", manifest: manifests["com.acme.mail"]! };
  const crm = { tenantId: "acme", appId: "com.acme.crm" };
  async function rejection(p: Promise<unknown>): Promise<{ code: string; detail?: Record<string, unknown> }> {
    try {
      await p;
    } catch (e) {
      return { code: (e as RootstockError).code, ...((e as RootstockError).detail ? { detail: (e as RootstockError).detail } : {}) };
    }
    throw new Error("resolved");
  }
  const body = async (res: Response) => ((await res.json()) as { error: { code: string; detail?: Record<string, unknown> } }).error;

  it("name the missing permissions in full, the source app, the user and the reason", async () => {
    const s = await setup({ policy: { requireConsentForClient: true } });
    // grant: the source app's grant lacks every scope the ceiling allows
    expect(await body(await s.exchange({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.mail"))).toMatchObject({
      code: "E_SCOPE_NOT_GRANTED",
      detail: { permissions: ["app:com.acme.mail:send", "app:com.acme.mail:outbox.read"], appId: "com.acme.crm", userId: "u1", reason: "grant", notGranted: ["send", "outbox.read"] },
    });
    // consent: granted, but the user has not consented
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    expect(await body(await s.exchange({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "app:com.acme.mail:send" }, "com.acme.mail"))).toMatchObject({
      code: "E_CONSENT_REQUIRED",
      detail: { permissions: ["app:com.acme.mail:send"], appId: "com.acme.crm", userId: "u1", reason: "consent" },
    });
    // ceiling: the host allows the user nothing of the target
    expect(await body(await s.exchange({ sub: "u1", scope: "app:com.acme.mail:send" }, "com.acme.crm"))).toMatchObject({
      code: "E_FORBIDDEN",
      detail: { permissions: ["app:com.acme.crm:contacts.read", "app:com.acme.crm:contacts.write", "app:com.acme.crm:status.read"], userId: "u1", reason: "ceiling" },
    });
  });

  it("say so when the target offers this kind of caller no scope at all", async () => {
    const s = await setup({ policy: { allowAnonymousClients: true } });
    // An app that declares no scope.
    expect(await body(await s.exchange({ sub: "u1" }, "com.acme.dash"))).toMatchObject({
      code: "E_FORBIDDEN",
      detail: { permissions: [], userId: "u1", reason: "principal", principal: "user" },
    });
    // An anonymous client of an app whose scopes are for users and apps only.
    expect(await body(await s.exchange({ via: "direct" }, "com.acme.mail"))).toMatchObject({
      code: "E_FORBIDDEN",
      detail: { permissions: ["app:com.acme.mail:send", "app:com.acme.mail:outbox.read"], reason: "principal", principal: "anonymous" },
    });
    // An app as itself, on scopes declared for users only.
    await s.admin("PUT", "/v1/apps/com.acme.mail/grant", { app: [{ resource: "app:com.acme.crm", access: ["*"] }], delegate: [], offline: false });
    const cron = s.auth.appPrincipal("acme", "com.acme.mail", "r1");
    expect(await rejection(s.auth.delegate(cron, { tenantId: "acme", appId: "com.acme.mail" }, { appId: "com.acme.crm", manifest: { ...manifests["com.acme.crm"]!, auth: { scopes: { "contacts.write": { principals: ["user"] } } } } }, {}))).toEqual({
      code: "E_FORBIDDEN",
      detail: { permissions: ["app:com.acme.crm:contacts.write"], appId: "com.acme.mail", reason: "principal", principal: "app" },
    });
  });

  it("put what the gateway took away on the principal", async () => {
    const s = await setup();
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "contacts.read" }, "com.acme.crm");
    const p = await s.authenticate(tok, "com.acme.crm");
    expect(p.scopes).toEqual(["contacts.read"]);
    expect(p.denied).toEqual({ "contacts.write": "ceiling", "status.read": "ceiling" });
    const all = await s.authenticate(await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.crm"), "com.acme.crm");
    expect(all.denied).toBeUndefined();
  });

  it("reach the calling app from app-to-app calls and offline calls", async () => {
    const s = await setup();
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", { ...crmGrant, delegate: [{ resource: "app:com.acme.mail", access: ["send"] }] });
    const from = await s.authenticate(await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "app:com.acme.crm:* app:com.acme.mail:outbox.read" }, "com.acme.crm"), "com.acme.crm");
    expect(await rejection(s.auth.delegate(from, crm, mail, {}))).toEqual({
      code: "E_SCOPE_NOT_GRANTED",
      detail: { permissions: ["app:com.acme.mail:outbox.read"], appId: "com.acme.crm", userId: "u1", reason: "grant", notGranted: ["outbox.read"] },
    });
    const narrow = await s.authenticate(await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "app:com.acme.crm:*" }, "com.acme.crm"), "com.acme.crm");
    expect(await rejection(s.auth.delegate(narrow, crm, mail, {}))).toMatchObject({ code: "E_FORBIDDEN", detail: { permissions: ["app:com.acme.mail:send", "app:com.acme.mail:outbox.read"], appId: "com.acme.crm", userId: "u1", reason: "ceiling" } });
    const wide = await s.authenticate(await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "*" }, "com.acme.crm"), "com.acme.crm");
    expect((await s.auth.delegate(wide, crm, mail, {})).denied).toEqual({ "outbox.read": "grant" });
    const cron = s.auth.appPrincipal("acme", "com.acme.crm", "r1");
    expect(await rejection(s.auth.delegate(cron, crm, mail, { userId: "u2" }))).toEqual({
      code: "E_CONSENT_REQUIRED",
      detail: { permissions: ["app:com.acme.mail:send"], appId: "com.acme.crm", userId: "u2", reason: "consent", offline: true },
    });
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", { ...crmGrant, offline: false }, { "if-match": "1" });
    expect(await rejection(s.auth.hostToken(cron, crm, { userId: "u2" }))).toMatchObject({ code: "E_CONSENT_REQUIRED", detail: { appId: "com.acme.crm", userId: "u2", reason: "grant", offline: true } });
  });

  it("tell the host which host scopes a call lost", async () => {
    const s = await setup();
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    await s.admin("PUT", "/v1/host-scopes", { "profile.read": {}, "orders.write": {} });
    const from = await s.authenticate(await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "app:com.acme.crm:* host:profile.read" }, "com.acme.crm"), "com.acme.crm");
    const c = decodeJwt((await s.auth.hostToken(from, crm, {})).token).payload as unknown as AccessTokenClaims;
    expect(c.scope).toBe("profile.read");
    expect(c.denied).toEqual({ "orders.write": "ceiling" });
    const asApp = decodeJwt((await s.auth.hostToken(from, crm, { as: "app" })).token).payload as unknown as AccessTokenClaims;
    expect(asApp.denied).toEqual({ "orders.write": "grant" });
  });
});

describe("requireConsentForDelegation", () => {
  const mail = { appId: "com.acme.mail", manifest: manifests["com.acme.mail"]! };
  const crmSelf = { appId: "com.acme.crm", manifest: manifests["com.acme.crm"]! };
  const crm = { tenantId: "acme", appId: "com.acme.crm" };
  async function withPolicy() {
    const s = await setup({ policy: { requireConsentForDelegation: true } });
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    await s.admin("PUT", "/v1/host-scopes", { "profile.read": {} });
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "app:com.acme.crm:* app:com.acme.mail:* host:profile.read" }, "com.acme.crm");
    // The app's own front end on its own backend needs no consent.
    const from = await s.authenticate(tok, "com.acme.crm");
    return { s, from };
  }
  const consent = (s: Awaited<ReturnType<typeof setup>>, scopes: { resource: string; access: string[] }[], extra: Record<string, unknown> = {}) =>
    s.admin("PUT", "/v1/users/u1/consents/com.acme.crm", { scopes, offline: false, ...extra });

  it("is off by default", async () => {
    const s = await setup();
    expect(((await (await s.admin("GET", "/v1/policy")).json()) as { requireConsentForDelegation: boolean }).requireConsentForDelegation).toBe(false);
  });

  it("intersects an app's call to another app for the user with the user's consent for the calling app", async () => {
    const { s, from } = await withPolicy();
    expect(from.scopes).toEqual(["contacts.read", "contacts.write", "status.read"]);
    let refused: { code?: string; detail?: unknown } = {};
    await s.auth.delegate(from, crm, mail, {}).catch((e: RootstockError) => (refused = { code: e.code, detail: e.detail }));
    expect(refused).toEqual({ code: "E_CONSENT_REQUIRED", detail: { permissions: ["app:com.acme.mail:send", "app:com.acme.mail:outbox.read"], appId: "com.acme.crm", userId: "u1", reason: "consent" } });
    await consent(s, [{ resource: "app:com.acme.mail", access: ["send"] }]);
    const p = await s.auth.delegate(from, crm, mail, {});
    expect(p).toMatchObject({ kind: "user-delegated", scopes: ["send"], denied: { "outbox.read": "consent" } });
    expect(p.consentId).toBeDefined();
    // Withdrawing the consent applies to the live token.
    await s.admin("DELETE", "/v1/users/u1/consents/com.acme.crm");
    expect(await errorCode(s.auth.delegate(from, crm, mail, {}))).toBe("E_CONSENT_REQUIRED");
    // An expired consent counts as none.
    await consent(s, [{ resource: "app:com.acme.mail", access: ["*"] }], { expiresAt: s.clock.now() + 60_000 });
    expect((await s.auth.delegate(from, crm, mail, {})).scopes).toEqual(["send", "outbox.read"]);
    s.clock.advance(61_000);
    expect(await errorCode(s.auth.delegate(from, crm, mail, {}))).toBe("E_CONSENT_REQUIRED");
  });

  it("leaves the app's own scopes, its own identity and offline calls as they were", async () => {
    const { s, from } = await withPolicy();
    expect((await s.auth.delegate(from, crm, crmSelf, {})).scopes).toEqual(["contacts.read", "contacts.write", "status.read"]);
    expect((await s.auth.delegate(from, crm, mail, { as: "app" })).scopes).toEqual(["send"]);
    await s.admin("PUT", "/v1/users/u2/consents/com.acme.crm", { scopes: [{ resource: "app:com.acme.mail", access: ["outbox.read"] }], offline: true });
    expect((await s.auth.delegate(s.auth.appPrincipal("acme", "com.acme.crm", "r1"), crm, mail, { userId: "u2" })).scopes).toEqual(["outbox.read"]);
  });

  it("intersects every host call for the user with the consent", async () => {
    const { s, from } = await withPolicy();
    let refused: { code?: string; detail?: unknown } = {};
    await s.auth.hostToken(from, crm, {}).catch((e: RootstockError) => (refused = { code: e.code, detail: e.detail }));
    expect(refused).toEqual({ code: "E_CONSENT_REQUIRED", detail: { permissions: ["host:profile.read"], appId: "com.acme.crm", userId: "u1", reason: "consent" } });
    await consent(s, [{ resource: "host:profile.read", access: ["call"] }]);
    expect(decodeJwt((await s.auth.hostToken(from, crm, {})).token).payload.scope).toBe("profile.read");
    // The app's own identity needs no consent.
    await s.admin("DELETE", "/v1/users/u1/consents/com.acme.crm");
    expect(decodeJwt((await s.auth.hostToken(from, crm, { as: "app" })).token).payload.scope).toBe("profile.read");
  });

  it("requires the consent for clients of another app, as requireConsentForClient does", async () => {
    const { s } = await withPolicy();
    const refused = await s.exchange({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.mail");
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("E_CONSENT_REQUIRED");
    await consent(s, [{ resource: "app:com.acme.mail", access: ["outbox.read"] }]);
    expect((await s.authenticate(await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.mail"), "com.acme.mail")).scopes).toEqual(["outbox.read"]);
  });
});

describe("named ceilings", () => {
  const mail = { appId: "com.acme.mail", manifest: manifests["com.acme.mail"]! };
  const crm = { tenantId: "acme", appId: "com.acme.crm" };
  const body = async (res: Response) => ((await res.json()) as { error?: { code: string; message: string; detail?: Record<string, unknown> } } & Record<string, unknown>);

  it("are defined with full names only, listed, and deleted", async () => {
    const s = await setup();
    const put = await s.admin("PUT", "/v1/ceilings/sales", { scope: "app:com.acme.crm:contacts.read  host:profile.read app:com.acme.crm:contacts.read" });
    expect(put.status).toBe(200);
    expect(await body(put)).toMatchObject({ name: "sales", scope: "app:com.acme.crm:contacts.read host:profile.read" });
    expect((await s.admin("PUT", "/v1/ceilings/bad", { scope: "contacts.read" })).status).toBe(400);
    expect((await s.admin("PUT", "/v1/ceilings/bad", { scope: "role:sales" })).status).toBe(400);
    expect((await s.admin("PUT", "/v1/ceilings/bad%20name", { scope: "*" })).status).toBe(400);
    expect((await s.admin("PUT", "/v1/ceilings/big", { scope: "app:a.b.c:" + "x".repeat(16 * 1024) })).status).toBe(400);
    expect(((await body(await s.admin("GET", "/v1/ceilings"))).items as { name: string }[]).map((c) => c.name)).toEqual(["sales"]);
    expect((await s.admin("DELETE", "/v1/ceilings/sales")).status).toBe(204);
    expect((await s.admin("GET", "/v1/ceilings/sales")).status).toBe(404);
  });

  it("stay as role:<name> in the token and are expanded on every request, so changes apply to live tokens", async () => {
    const s = await setup();
    await s.admin("PUT", "/v1/ceilings/sales", { scope: "app:com.acme.crm:contacts.read" });
    const tok = await s.token({ sub: "u1", scope: "role:sales status.read" }, "com.acme.crm");
    expect(decodeJwt(tok).payload.scope).toBe("role:sales app:com.acme.crm:status.read");
    const p = await s.authenticate(tok, "com.acme.crm");
    expect(p.scopes).toEqual(["contacts.read", "status.read"]);
    expect(p.ceiling).toEqual(["role:sales", "app:com.acme.crm:status.read"]);
    await s.admin("PUT", "/v1/ceilings/sales", { scope: "app:com.acme.crm:*" });
    expect((await s.authenticate(tok, "com.acme.crm")).scopes).toEqual(["contacts.read", "contacts.write", "status.read"]);
    await s.admin("DELETE", "/v1/ceilings/sales");
    expect((await s.authenticate(tok, "com.acme.crm")).scopes).toEqual(["status.read"]);
  });

  it("are expanded for app-to-app and host calls too", async () => {
    const s = await setup();
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    await s.admin("PUT", "/v1/host-scopes", { "profile.read": {}, "orders.write": {} });
    await s.admin("PUT", "/v1/ceilings/sales", { scope: "app:com.acme.crm:* app:com.acme.mail:send host:profile.read" });
    const from = await s.authenticate(await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft", scope: "role:sales" }, "com.acme.crm"), "com.acme.crm");
    const p = await s.auth.delegate(from, crm, mail, {});
    expect(p.scopes).toEqual(["send"]);
    expect(p.ceiling).toEqual(["role:sales"]);
    expect(decodeJwt((await s.auth.hostToken(from, crm, {})).token).payload.scope).toBe("profile.read");
  });

  it("refuse an unknown name, too many names, and an exchange narrows to plain entries", async () => {
    const s = await setup();
    await s.admin("PUT", "/v1/ceilings/sales", { scope: "app:com.acme.crm:contacts.read app:com.acme.crm:contacts.write" });
    expect(await body(await s.exchange({ sub: "u1", scope: "role:nobody" }, "com.acme.crm"))).toMatchObject({ error: { code: "E_ASSERTION_INVALID", detail: { ceilings: ["nobody"] } } });
    const many = Array.from({ length: 33 }, (_, i) => "role:r" + i).join(" ");
    expect((await body(await s.exchange({ sub: "u1", scope: many }, "com.acme.crm"))).error?.code).toBe("E_ASSERTION_INVALID");
    const narrowed = await s.token({ sub: "u1", scope: "role:sales" }, "com.acme.crm", "contacts.write");
    expect(decodeJwt(narrowed).payload.scope).toBe("app:com.acme.crm:contacts.write");
  });

  it("an assertion's scope has at most 16 KiB", async () => {
    const s = await setup();
    const entries = (n: number) => Array.from({ length: n }, (_, i) => `app:com.acme.m${String(i).padStart(4, "0")}:*`).join(" ");
    const over = entries(800);
    expect(new TextEncoder().encode(over).length).toBeGreaterThan(16 * 1024);
    expect(await body(await s.exchange({ sub: "u1", scope: over }, "com.acme.crm"))).toMatchObject({ error: { code: "E_ASSERTION_INVALID", detail: { limit: 16 * 1024 } } });
    expect((await s.exchange({ sub: "u1", scope: "contacts.read" }, "com.acme.crm", over)).status).toBe(400);
    const under = entries(700);
    expect(new TextEncoder().encode(under).length).toBeLessThanOrEqual(16 * 1024);
    expect((await s.exchange({ sub: "u1", scope: under + " app:com.acme.crm:*" }, "com.acme.crm")).status).toBe(200);
  });
});

describe("revocation per app", () => {
  const mail = { appId: "com.acme.mail", manifest: manifests["com.acme.mail"]! };
  const crm = { tenantId: "acme", appId: "com.acme.crm" };

  it("voids the user's tokens through or for the apps named, and leaves the others", async () => {
    const s = await setup();
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    const own = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.crm");
    const viaCrm = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.mail");
    const mailOwn = await s.token({ sub: "u1", azp: "com.acme.mail", via: "graft" }, "com.acme.mail");
    const other = await s.token({ sub: "u2", azp: "com.acme.crm", via: "graft" }, "com.acme.crm");
    s.clock.advance(1000);
    const res = await s.admin("POST", "/v1/users/u1/revoke", { apps: ["com.acme.crm"] });
    expect(await res.json()).toEqual({ userId: "u1", before: s.clock.now(), apps: ["com.acme.crm"] });
    expect(await errorCode(s.authenticate(own, "com.acme.crm"))).toBe("E_TOKEN_INVALID");
    expect(await errorCode(s.authenticate(viaCrm, "com.acme.mail"))).toBe("E_TOKEN_INVALID");
    expect((await s.authenticate(mailOwn, "com.acme.mail")).userId).toBe("u1");
    expect((await s.authenticate(other, "com.acme.crm")).userId).toBe("u2");
    // An assertion signed before the revocation is refused for those apps too; a new one is not.
    expect(((await (await s.exchange({ sub: "u1", azp: "com.acme.crm", via: "graft", iat: Math.floor(s.clock.now() / 1000) - 5 }, "com.acme.crm")).json()) as { error: { code: string } }).error.code).toBe("E_ASSERTION_INVALID");
    s.clock.advance(1000);
    expect((await s.authenticate(await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.crm"), "com.acme.crm")).userId).toBe("u1");
  });

  it("voids the offline consent of the apps named only", async () => {
    const s = await setup();
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    await s.admin("PUT", "/v1/users/u2/consents/com.acme.crm", { scopes: [{ resource: "app:com.acme.mail", access: ["*"] }], offline: true });
    const cron = s.auth.appPrincipal("acme", "com.acme.crm", "r1");
    expect((await s.auth.delegate(cron, crm, mail, { userId: "u2" })).scopes).toEqual(["send", "outbox.read"]);
    s.clock.advance(1000);
    await s.admin("POST", "/v1/users/u2/revoke", { apps: ["com.acme.mail"] });
    expect((await s.auth.delegate(cron, crm, mail, { userId: "u2" })).scopes).toEqual(["send", "outbox.read"]);
    await s.admin("POST", "/v1/users/u2/revoke", { apps: ["com.acme.crm"] });
    expect(await errorCode(s.auth.delegate(cron, crm, mail, { userId: "u2" }))).toBe("E_CONSENT_REQUIRED");
  });

  it("checks the list of apps", async () => {
    const s = await setup();
    for (const apps of [[], "com.acme.crm", ["not an app"], Array.from({ length: 101 }, (_, i) => "com.acme.a" + i)]) {
      expect((await s.admin("POST", "/v1/users/u1/revoke", { apps })).status).toBe(400);
    }
  });
});

describe("ceiling changes", () => {
  it("make offline consents recorded before them need renewing, and leave online tokens alone", async () => {
    const s = await setup();
    await s.admin("PUT", "/v1/apps/com.acme.crm/grant", crmGrant);
    await s.admin("PUT", "/v1/users/u2/consents/com.acme.crm", { scopes: [{ resource: "app:com.acme.mail", access: ["*"] }], offline: true });
    const cron = s.auth.appPrincipal("acme", "com.acme.crm", "r1");
    const crm = { tenantId: "acme", appId: "com.acme.crm" };
    const mail = { appId: "com.acme.mail", manifest: manifests["com.acme.mail"]! };
    const tok = await s.token({ sub: "u2", azp: "com.acme.crm", via: "graft" }, "com.acme.crm");
    s.clock.advance(1000);
    const res = await s.admin("POST", "/v1/users/u2/ceiling-changed", {});
    expect(await res.json()).toEqual({ userId: "u2", at: s.clock.now() });
    let refused: { code?: string; detail?: unknown } = {};
    await s.auth.delegate(cron, crm, mail, { userId: "u2" }).catch((e: RootstockError) => (refused = { code: e.code, detail: e.detail }));
    expect(refused).toMatchObject({ code: "E_CONSENT_REQUIRED", detail: { appId: "com.acme.crm", userId: "u2", reason: "consent", offline: true } });
    expect(await errorCode(s.auth.hostToken(cron, crm, { userId: "u2" }))).toBe("E_CONSENT_REQUIRED");
    // The user's own token is not affected: its ceiling is what the host signed.
    expect((await s.authenticate(tok, "com.acme.crm")).userId).toBe("u2");
    s.clock.advance(1000);
    await s.admin("PUT", "/v1/users/u2/consents/com.acme.crm", { scopes: [{ resource: "app:com.acme.mail", access: ["send"] }], offline: true });
    expect((await s.auth.delegate(cron, crm, mail, { userId: "u2" })).scopes).toEqual(["send"]);
    expect((await s.admin("POST", "/v1/users/u2/ceiling-changed", { at: "now" })).status).toBe(400);
  });
});

describe("signing keys", () => {
  it("rotate after 30 days and keep the previous key published", async () => {
    const s = await setup();
    const t1 = await s.token({ sub: "u1" }, "com.acme.crm");
    const kid1 = decodeJwt(t1).header.kid;
    s.clock.advance(31 * 86_400_000);
    const t2 = await s.token({ sub: "u1" }, "com.acme.crm");
    const kid2 = decodeJwt(t2).header.kid;
    expect(kid2).not.toBe(kid1);
    const kids = ((await (await s.call("GET", "/.well-known/jwks.json")).json()) as { keys: { kid: string }[] }).keys.map((k) => k.kid);
    expect(kids).toEqual([kid2, kid1]);
    expect((await s.authenticate(t2, "com.acme.crm")).userId).toBe("u1");
  });

  it("keeps private keys sealed in storage", async () => {
    const s = await setup();
    await s.token({ sub: "u1" }, "com.acme.crm");
    const stored = await s.backend.platform().signingKeys();
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain('"d"');
  });
});

describe("jwksUri tenants", () => {
  it("fetches, caches and refetches on an unknown kid", async () => {
    const { AuthImpl } = await import("../../src/auth/auth.js");
    const { memoryBackend, testEnv } = await import("./helpers.js");
    const k1 = await hostKey();
    const k2 = await hostKey();
    let served = [k1.publicJwk];
    let fetches = 0;
    let now = Date.UTC(2026, 11, 25);
    const fetcher = (async () => {
      fetches++;
      return Response.json({ keys: served });
    }) as unknown as typeof fetch;
    const auth = new AuthImpl(testEnv(), { backend: memoryBackend(), now: () => now, fetch: fetcher, manifest: async (_t, id) => manifests[id] });
    const put = new Request(URL_BASE + "/v1/tenants/acme", { method: "PUT", headers: { authorization: "Bearer op-key", "content-type": "application/json" }, body: JSON.stringify({ issuer: ISSUER, jwksUri: "https://erp.acme.test/jwks" }) });
    expect((await auth.handle(put, new URL(put.url)))!.status).toBe(200);
    let jti = 0;
    const exchange = async (key: CryptoKey, kid: string) => {
      const iat = Math.floor(now / 1000);
      const subject = await signJwt({ alg: "EdDSA", kid }, { iss: ISSUER, aud: "rootstock", sub: "u", iat, exp: iat + 60, jti: "x" + ++jti, scope: "*" }, key);
      const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: subject, subject_token_type: "urn:ietf:params:oauth:token-type:jwt", audience: "app:com.acme.crm" });
      const req = new Request(URL_BASE + "/v1/token", { method: "POST", body });
      return (await auth.handle(req, new URL(req.url)))!.status;
    };
    expect(await exchange(k1.privateKey, "h1")).toBe(200);
    expect(await exchange(k1.privateKey, "h1")).toBe(200);
    expect(fetches).toBe(1);
    served = [{ ...k2.publicJwk, kid: "h2" }];
    expect(await exchange(k2.privateKey, "h2")).toBe(400);
    expect(fetches).toBe(1);
    now += 31_000;
    expect(await exchange(k2.privateKey, "h2")).toBe(200);
    expect(fetches).toBe(2);
  });
});
