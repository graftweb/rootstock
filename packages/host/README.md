# @graftweb/rootstock-host

For host backends that use Rootstock: sign user assertions, exchange them for Rootstock access tokens, call the admin and operator APIs, and verify the tokens Rootstock sends the host. Only WebCrypto and `fetch`: Node, Deno, Cloudflare Workers and browsers alike.

```ts
import { createAdminClient, createOperatorClient, createTokenClient, generateSigningKey, importSigningKey } from "@graftweb/rootstock-host";

// Once: a key pair; keep privateJwk secret, register publicJwk.
const { publicJwk, privateJwk } = await generateSigningKey();
await createOperatorClient({ url, operatorKey }).putTenant("acme", { issuer: "https://erp.acme.com", jwks: { keys: [publicJwk] }, hostUrl: "https://erp.acme.com/api" });

const key = await importSigningKey(privateJwk);

// Decisions: what the host decided, in its own way, recorded in Rootstock.
const admin = createAdminClient({ url, tenantId: "acme", key });
const req = await admin.authRequests("com.acme.crm");
await admin.putGrant("com.acme.crm", { appPermissions: req.requested.app, delegable: req.requested.delegate, offline: req.requested.offline }, { ifMatch: req.grant?.revision });

// Per request: a token for the user, through the app the Graft router says is calling.
const tokens = createTokenClient({ url, issuer: "https://erp.acme.com", key });
const { access_token } = await tokens.exchange({ app: "com.acme.crm", userId: "u1", azp: "com.acme.crm", via: "graft" });
```

`scope` in `exchange` is the user's ceiling (default `"*"`); `narrow` narrows the token further. Omit `via` and `azp` when the host backend itself calls an app for a user.

The host backend verifies calls from apps (`env.RS.host()`) with `createHostVerifier({ url, tenantId }).verifyRequest(request)`, which resolves to the calling app, the user and the host scopes.

Usage alerts (`admin.putUsageAlerts({ url, rules })`) call the host's webhook; `verifyWebhook(secret, request)` checks the `Rootstock-Signature` of such a call and resolves to the `UsageAlertEvent`. `admin.metrics(appId, { from, to, step })` reads an app's metered usage.
