import { expect, test } from "@playwright/test";
import { createAdminClient, createTokenClient, importSigningKey } from "@graftweb/rootstock-host";
import { appOrigin, appUrl } from "@graftweb/rootstock-protocol";
import { readFileSync } from "node:fs";

// The platform side of the online end to end, from Node: tokens from the exchange, revocation, and the app's own
// origin. The browser side is e2e/notes.spec.ts, run against the same tenant.
const state = JSON.parse(readFileSync(process.env.ROOTSTOCK_ONLINE_STATE!, "utf8")) as { url: string; tenant: string; issuer: string; privateJwk: JsonWebKey };
const APP = "com.example.notes";
const template = process.env.ROOTSTOCK_APP_ORIGIN;

const key = await importSigningKey(state.privateJwk);
const admin = createAdminClient({ url: state.url, tenantId: state.tenant, key });
const tokenClient = () => createTokenClient({ url: state.url, issuer: state.issuer, key });
const notes = (token: string, base = appUrl(state.url, state.tenant, APP, "/notes")) => fetch(base, { headers: { authorization: "Bearer " + token } });

// They do not drive a browser: once is enough.
test.beforeEach(({ browserName }) => test.skip(browserName !== "chromium", "runs in one project"));

test("a host assertion is exchanged for a token that opens the app's API on the gateway", async () => {
  const t = await tokenClient().exchange({ app: APP, userId: "online-api" });
  expect(t.token_type.toLowerCase()).toBe("bearer");
  const res = await notes(t.access_token);
  expect(res.status).toBe(200);
  expect(((await res.json()) as { notes: unknown[] }).notes).toEqual([]);
  // Under the gateway's origin every response is sandboxed.
  expect(res.headers.get("content-security-policy") ?? "").toContain("sandbox");
  expect((await notes("not-a-token")).status).toBe(401);
});

test("the app answers on its own origin, with the same token and data", async () => {
  test.skip(!template, "ROOTSTOCK_APP_ORIGIN is not set");
  const t = await tokenClient().exchange({ app: APP, userId: "online-origin" });
  const text = "on its origin " + Date.now();
  const add = await fetch(appUrl(state.url, state.tenant, APP, "/notes"), {
    method: "POST",
    headers: { authorization: "Bearer " + t.access_token, "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  expect(add.ok).toBe(true);
  const origin = await appOrigin(template!, state.tenant, APP);
  const res = await notes(t.access_token, origin + "/notes");
  expect(res.status).toBe(200);
  expect(((await res.json()) as { notes: { text: string }[] }).notes.map((n) => n.text)).toContain(text);
  expect(res.headers.get("content-security-policy") ?? "").not.toContain("sandbox");
  // Nothing of the platform is served there: /v1/... is the app's path, which the notes backend does not have.
  expect((await notes(t.access_token, origin + "/v1/tenants/" + state.tenant)).status).toBe(404);
});

test("revoking a user voids the tokens issued before, and new ones work", async () => {
  const user = "online-revoked";
  const before = await tokenClient().exchange({ app: APP, userId: user });
  expect((await notes(before.access_token)).status).toBe(200);
  await admin.revokeUser(user);
  // The gateway reuses what it knows of a tenant for a moment (ROOTSTOCK_AUTH_CACHE_MS).
  await expect.poll(async () => (await notes(before.access_token)).status, { timeout: 30_000 }).toBe(401);
  // Token times are in seconds: one issued in the second of the revocation counts as before it.
  await new Promise((r) => setTimeout(r, 1_100));
  const after = await tokenClient().exchange({ app: APP, userId: user });
  expect((await notes(after.access_token)).status).toBe(200);
});
