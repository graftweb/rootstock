import { describe, expect, it } from "vitest";
import { createAdminClient, createHostVerifier, createOperatorClient, createTokenClient, generateSigningKey } from "../../../host/src/index.js";
import { AuthImpl } from "../../src/auth/auth.js";
import { URL_BASE, manifests, memoryBackend, testEnv } from "./helpers.js";

describe("host library against the auth module", () => {
  it("registers, grants, exchanges and verifies end to end", async () => {
    const auth = new AuthImpl(testEnv(), { backend: memoryBackend(), manifest: async (_t, id) => manifests[id] });
    const fetcher = (async (input: string, init?: RequestInit) => {
      const req = new Request(input, init);
      return (await auth.handle(req, new URL(req.url))) ?? new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const { key, publicJwk } = await generateSigningKey();
    const issuer = "https://erp.acme.test";
    await createOperatorClient({ url: URL_BASE, operatorKey: "op-key", fetch: fetcher }).putTenant("acme", { issuer, jwks: { keys: [publicJwk] }, hostUrl: "https://erp.acme.test/api" });

    const admin = createAdminClient({ url: URL_BASE, tenantId: "acme", key, fetch: fetcher });
    const req = await admin.getAuthRequests("com.acme.crm");
    expect(req.missing.offline).toBe(true);
    const g1 = await admin.putGrant("com.acme.crm", { app: req.requested.app, delegate: req.requested.delegate, offline: true });
    await expect(admin.putGrant("com.acme.crm", { app: [], delegate: [], offline: false })).rejects.toMatchObject({ code: "E_CONFLICT", httpStatus: 409 });
    const g2 = await admin.putGrant("com.acme.crm", { app: req.requested.app, delegate: req.requested.delegate, offline: true, note: "approved" }, { ifMatch: g1.revision });
    expect(g2.revision).toBe(2);
    expect((await admin.getAuthRequests("com.acme.crm")).missing).toMatchObject({ app: [], delegate: [], offline: false });
    await admin.putHostScopes({ "profile.read": {}, "orders.write": {} });

    const tokens = createTokenClient({ url: URL_BASE, issuer, key, fetch: fetcher });
    const t = await tokens.exchange({ app: "com.acme.mail", userId: "u1", azp: "com.acme.crm", via: "graft" });
    expect(t.scope).toBe("send");
    const target = { tenantId: "acme", appId: "com.acme.mail", path: "/" };
    const principal = await auth.authenticate(new Request(URL_BASE + "/acme/com.acme.mail/", { headers: { authorization: "Bearer " + t.access_token } }), target, manifests["com.acme.mail"]!);
    expect(principal).toMatchObject({ kind: "client", appId: "com.acme.crm", userId: "u1", scopes: ["send"] });

    const crmToken = await tokens.exchange({ app: "com.acme.crm", userId: "u1", azp: "com.acme.crm", via: "graft" });
    const from = await auth.authenticate(new Request(URL_BASE + "/acme/com.acme.crm/", { headers: { authorization: "Bearer " + crmToken.access_token } }), { ...target, appId: "com.acme.crm" }, manifests["com.acme.crm"]!);
    const { token, url } = await auth.hostToken(from, { tenantId: "acme", appId: "com.acme.crm" }, {});
    const verifier = createHostVerifier({ url: URL_BASE, tenantId: "acme", fetch: fetcher });
    const call = await verifier.verifyRequest(new Request(url, { headers: { authorization: "Bearer " + token } }));
    expect(call).toMatchObject({ tenantId: "acme", appId: "com.acme.crm", userId: "u1", scopes: ["profile.read"], denied: { "orders.write": "grant" } });
    await expect(verifier.verify(t.access_token)).rejects.toMatchObject({ code: "E_TOKEN_INVALID" });
    await expect(createHostVerifier({ url: URL_BASE, tenantId: "other", fetch: fetcher }).verify(token)).rejects.toMatchObject({ code: "E_TOKEN_INVALID" });

    await admin.revokeUser("u1", Date.now() + 60_000);
    await expect(auth.authenticate(new Request(URL_BASE + "/acme/com.acme.mail/", { headers: { authorization: "Bearer " + t.access_token } }), target, manifests["com.acme.mail"]!)).rejects.toMatchObject({ code: "E_TOKEN_INVALID" });
  });
});
