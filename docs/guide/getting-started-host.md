# Getting started: host

A host backend connects to Rootstock once (a key pair and a tenant), then, as it runs: publishes app backends, records what it decided they may do, and gets tokens for its users. Rootstock never asks a user anything; how the host decides — a prompt, an administrator's approval, trusting every installed app — is up to the host.

## 1. Run Rootstock

For development, `rootstock dev` (from `@graftweb/rootstock-cli`) runs everything locally and registers a tenant for you; see [Getting started: app](getting-started-app.md#7-run-it-locally). To run Rootstock yourself:

```sh
npm install @graftweb/rootstock-cli @graftweb/rootstock-server workerd
npx rootstock serve --port 8787 --data ./rootstock-data
```

`serve` runs the platform as several `workerd` processes (control, SQL and `--workers N` gateway processes on consecutive ports), so that an app that hangs one of them does not hold up the others; `--single-process` runs one. See the [CLI README](../../packages/cli/README.md#processes).

| Variable | |
|---|---|
| `ROOTSTOCK_URL` | the gateway's public URL; also the issuer of Rootstock tokens, so changing it invalidates every token issued so far |
| `ROOTSTOCK_KEK` | 32 random bytes, base64: seals secrets and signing keys at rest. Generated into the data directory on first `serve` if unset |
| `ROOTSTOCK_OPERATOR_KEY` | registers tenants. Generated into the data directory (`operator-key`) on first `serve` if unset; `serve` prints where |
| `ROOTSTOCK_APP_ORIGIN` | optional: `https://{key}.<domain>`, to serve each app on its own origin too ([App origins](app-origins.md)) |
| `ROOTSTOCK_ADMIN_KEYS` | `tenant:key` or `tenant:key:expiry` pairs (expiry an ISO 8601 date or date-time), comma separated: static admin keys for the admin API, for development and single-tenant deployments |
| `ROOTSTOCK_CLIENT_IP_HEADER` | the request header with the client's address, set by whatever is in front of the gateway: `cf-connecting-ip` on Cloudflare (preset), the reverse proxy's header (such as `x-real-ip`) on your own server. Unset, nothing is limited per address |
| `ROOTSTOCK_RATE_LIMITS` | overrides of the rate limits, JSON: `{ "app": { "rate": 100, "burst": 200 } }`; the names and defaults are in [docs/design](../design/README.md) §8.1 |
| `ROOTSTOCK_AUTH_CACHE_MS` | how long the gateway reuses what it read of a tenant's grants, consents, revocations and policy, in milliseconds. Default 2000; `0` reads them on every request. It bounds how long a revocation takes to reach every isolate |
| `ROOTSTOCK_RETENTION_DAYS` | days an uninstalled app's data is kept before it is purged; default 30, `0` keeps it until you delete it (`serve --retention-days`) |
| `ROOTSTOCK_LARGE_OPS` | package uploads and blob streams of unknown length (on Cloudflare) at a time per isolate, the operations that hold megabytes in memory. Default 2; the others wait their turn |

On Cloudflare the same variables are the worker's vars and secrets: `npx rootstock deploy-cloudflare --url https://<gateway>` (with `@graftweb/rootstock-server` and `wrangler` installed, after `npx wrangler login`) deploys Rootstock to your account, generates the KEK and the operator key, and keeps them in `.rootstock/`; see [Operations](operations.md).

## 2. A key pair and a tenant

```sh
npm install @graftweb/rootstock-host
```

```ts
import { createOperatorClient, generateSigningKey } from "@graftweb/rootstock-host";

const { publicJwk, privateJwk } = await generateSigningKey(); // Ed25519; "ES256" for P-256
// Keep privateJwk in your secret store or KMS. Register the public key:
await createOperatorClient({ url: "https://rs.example.com", operatorKey }).putTenant("acme", {
  issuer: "https://erp.acme.com",              // the iss of your assertions; unique on the deployment
  jwks: { keys: [publicJwk] },                 // or jwksUri: "https://erp.acme.com/.well-known/rootstock-jwks.json"
  hostUrl: "https://erp.acme.com/api/apps",    // where apps' env.RS.host() calls go
  location: { hint: "weur" },                  // optional, Cloudflare: where the tenant's data is created
});
```

On Cloudflare, a host that is a Worker in the same account as Rootstock needs a custom domain for `hostUrl`, or a service binding (`rootstock deploy-cloudflare --service <origin>=<worker>`): Cloudflare refuses requests from one Worker to another's `*.workers.dev` address in the same account ([Operations](operations.md#topology)).

The operator is whoever runs the deployment; when you host Rootstock yourself, it is you. A `jwksUri` lets you rotate keys without the operator: Rootstock caches it for five minutes and refetches when it sees a kid it does not know.

## 3. The admin client

```ts
import { createAdminClient, importSigningKey } from "@graftweb/rootstock-host";

const key = await importSigningKey(privateJwk);
const admin = createAdminClient({ url: "https://rs.example.com", tenantId: "acme", key });
```

Every call signs a fresh short JWT with your key (`private_key_jwt`: iss = sub = the tenant id, aud = the gateway URL, five minutes at most, used once). In development, `createAdminClient({ url, tenantId, apiKey })` uses a static key from `ROOTSTOCK_ADMIN_KEYS` instead.

## 4. Publish a backend

```sh
npx rootstock secrets set MAIL_KEY --app com.example.notes --url https://rs.example.com --key "$ROOTSTOCK_ADMIN_KEY" < mail-key.txt
npx rootstock deploy ./notes --url https://rs.example.com --key "$ROOTSTOCK_ADMIN_KEY"
```

Set the secrets the manifest marks `required` first (`admin.putSecret`, or as above): a deployment without them is refused with `E_SECRET_MISSING`. A secret can be set before the app's first deployment.

Or from your backend, for example when an AI assistant in your host built the package:

```ts
await admin.putPackage("com.example.notes", digest, zip);           // idempotent; the digest is checked
const d = await admin.deploy("com.example.notes", { digest });     // migrations, the smoke check, then the switch
```

When one package goes to many tenants (a SaaS whose every customer runs the same apps), the operator puts it in the **catalog** once and each tenant deploys it by digest, without uploading it:

```ts
await operator.putCatalogPackage(digest, zip);                      // operator key; stored once for every tenant
await admin.deploy("com.example.notes", { digest: "catalog:" + digest });   // each tenant: no upload
```

A tenant reaches only what the operator put in the catalog, never another tenant's packages. See [operations](operations.md#a-package-catalog-for-many-tenants).

Before the switch the new deployment is loaded and gets the platform event `health` (the app's `health()` handler); if it fails, the deployment fails with `E_DEPLOY_CHECK_FAILED`, the active one stays, and `d.check` says why. With `{ digest, canary: { percent: 10 } }` it becomes a canary instead: it serves 10% of the requests until its numbers promote it (or roll it back with `E_CANARY_FAILED`), or until `admin.endCanary(appId, "promote" | "abort")`; `deployment.canary` has its settings and counts.

Apps that must change together (an order app, its inventory and its reports) go out as one **deployment group**: they all switch, or none does.

```ts
const g = await admin.deployGroup({ items: [{ appId: "com.example.orders", digest: d1 }, { appId: "com.example.stock", digest: d2 }] });
// g.status "active": every pointer switched in one transaction. Any app's preflight, migration, smoke check or switch failing
// fails the whole group (the error names detail.appId), and no app switches.
await admin.rollbackDeploymentGroup(g.id);   // every app back to its deployment from before the group, again together
```

Each app is migrated and checked first; then all pointers switch in one transaction of the tenant's registry. Migrations are not rolled back when another app fails, so they must be compatible with the active code, as for one app. A group has no canary. An item takes `grant` and `requireGrant` as a single deployment does: every item's grant is checked before anything begins, every grant is written right before the switch (which then waits `ROOTSTOCK_AUTH_CACHE_MS` once), and when the group fails after that, every grant is put back; each item's `grantRevision` says what was written. `getDeploymentGroup(id)` and `listDeploymentGroups()` show groups; each deployment of one has `group`. A rollback needs every app to still run the group's deployment and to have had one before it.

`admin.listDeployments(appId)` (`{ items, active }`, newest first), `rollback(appId, { to })` and `promote(draftId)` manage versions; a draft (`<appId>--draft-<n>`) is an app of its own, with its own data and grant. An app has one active backend: keeping front ends and backend compatible is the host's job when it pushes updates.

An app that keeps missing its wall clock or hitting platform limits (10 times within 5 minutes), or that a self-hosted server's watchdog blames for repeated restarts, is suspended: it answers 503 `E_APP_SUSPENDED`. After a cooldown of 5 minutes (15, then 60, when it is suspended again) a few invocations run as probes; when they pass it is resumed on its own, when one fails it is suspended again. The next deployment or rollback, or `admin.deleteSuspension(appId)`, resumes it at once. `admin.getSuspension(appId)` shows whether it is suspended, until when, and the strikes that count. Your webhook (§11) hears of each suspension and resumption.

## 5. Decide

A manifest asks; the host decides. Nothing an app asks for works until the host records it.

```ts
const req = await admin.getAuthRequests("com.example.notes");
// req.requested: what the active version asks for; req.missing: what the grant lacks; req.grant: the current one
await admin.putGrant(
  "com.example.notes",
  {
    app: [
      ...req.requested.app,                 // with its own identity (cron, queues, { as: "app" })
      ...req.requested.egress.map((origin) => ({ resource: "net:" + origin, access: ["fetch"] })),   // egress
      ...req.requested.public.map((prefix) => ({ resource: "public:" + prefix, access: ["anonymous"] })), // public paths
    ],
    delegate: req.requested.delegate,      // the most it may do for a user
    offline: req.requested.offline,         // whether it may act for users who are away
    basedOnManifest: req.manifestHash,
  },
  { ifMatch: req.grant?.revision },         // E_CONFLICT if someone changed it meanwhile
);
await admin.putResources("com.example.notes", [{ binding: "DB", granted: true }]);
await admin.putSecret("com.example.notes", "STRIPE_KEY", value);
```

To show a person one list for a Graft app — what its front end asks of Graft and its backend of Rootstock — use `describeInstall({ graft: manifest, rootstock: req, graftGrant })` from `@graftweb/rootstock-graft/host`: items marked `granted: false` are new, `warnings` flag a front end and backend that do not fit, and `markdown` renders it. It decides nothing.

**Decide before the switch.** For an upgrade, decide on the new package before it takes traffic, so that its new requests are not refused in between:

```ts
const asked = await admin.getPackageAuthRequests("com.example.notes", digest);   // the uploaded package, against the current grant
// show asked.missing, then deploy with the grant in one call:
await admin.deploy("com.example.notes", {
  digest,
  grant: { app: asked.requested.app, delegate: asked.requested.delegate, offline: asked.requested.offline, basedOnManifest: asked.manifestHash, ifMatch: asked.grant?.revision },
  requireGrant: true,
});
```

`grant` is checked before the migrations (`E_CONFLICT` when `ifMatch` is not the current revision) and written right before the switch, or before a canary starts; the switch then waits `ROOTSTOCK_AUTH_CACHE_MS` (default 2 s), so no isolate serves the new version with the old grant. During that wait the version still active already has the new grant: what you approved for the new version applies to the old one for those seconds too (and for good, if the switch is what fails and the grant cannot be put back). When the switch fails, the grant is put back as it was. `requireGrant: true` refuses the deployment while the grant (the new one, if given) lacks anything the package asks for: `E_SCOPE_NOT_GRANTED` with `detail.missing`, before the migrations and once more right before the switch; the active deployment stays. The answer's `grantRevision` is the revision written.

A permission is `{ resource, access }`: `app:<appId>` with scope names, `host:<scope>` with `["call"]`, `infra:<kv|blob>:<name>` with `["r"]` or `["r","w"]`, `infra:sql:<appId>/<binding>` with `["r"]` (read another app's SQL database, which that app must list in `exports`; as for shared resources, only `"r"` itself counts, not `"*"`), `net:<origin>` with `["fetch"]`, `public:<path prefix>` with `["anonymous"]`. `"*"` in `access`, `app:*` and `host:*` are wildcards for a host that trusts silently. Decisions apply to running deployments at once; a newer version's new requests stay off until you grant them.

A shared resource (`infra:kv:<name>`, `infra:blob:<name>`) belongs to the tenant, not to an app. Its quota is its own, the same for every app that writes to it (100 MB by default):

```ts
await admin.listSharedResources();                                             // those in grants: bytes, objects, quota, grantees
await admin.putSharedResource("kv", "acme.crm/contacts", { quota: 1 << 30 }); // null returns to the default
await admin.deleteSharedResource("kv", "acme.crm/contacts", { force: true }); // empties it; without force, E_CONFLICT while grants name it
```

## 6. Tokens for users

For each request a user's front end makes to a backend, your backend signs an assertion — who the user is, the most they may do, which app the request comes through — and exchanges it for a short Rootstock token.

```ts
import { createTokenClient } from "@graftweb/rootstock-host";

const tokens = createTokenClient({ url: "https://rs.example.com", issuer: "https://erp.acme.com", key });

// An endpoint of your backend, behind your own session check:
app.post("/api/rootstock-token", async (req, res) => {
  const user = requireSession(req);
  const { azp, target } = req.body;                          // from your trusted host page; see below
  const t = await tokens.exchange({
    app: target,
    userId: user.id,
    azp,
    via: "graft",
    scope: user.isAdmin ? "*" : "app:*:*",                   // the user's ceiling, in your terms
    claims: { roles: user.roles },                           // passed to the app, not interpreted
  });
  res.json({ access_token: t.access_token, expires_in: t.expires_in });
});
```

With Graft, register the proxy on the host page; apps then call `backend(app).fetch(path)` and never see the token:

```ts
import { rootstockProxy } from "@graftweb/rootstock-graft/host";

rootstockProxy(host, {
  gateway: "https://rs.example.com/acme",
  getToken: ({ azp, target, scope }) =>
    fetch("/api/rootstock-token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ azp, target, narrow: scope }) }).then((r) => r.json()),
});
```

The proxy runs in the host page and calls the gateway from the browser; app paths accept cross-origin calls without credentials (CORS), so the gateway need not share the page's origin.

`azp` is the calling app as Graft's router saw it; the proxy never takes it from the app. A `scope` an app asks for may only narrow the token: pass it as `narrow`, never as the user's ceiling.

`exchange()` takes friendlier names than the wire: `app` is the assertion's `target` and the exchange's `audience` (`app:<id>`), `userId` the assertion's `sub`, `scope` the user's ceiling in the assertion, and `narrow` the exchange's `scope` parameter.

Without Graft, give the front end a token the same way, with `via: "direct"` and the source app if you know it. Tokens last five minutes (`policy.accessTokenTtlSeconds`) and are valid for one app.

## 7. Your backend calling apps

```ts
import { signAdminJwt } from "@graftweb/rootstock-host";

// As the administrator: an admin JWT is a "host" principal on app paths (a static admin key opens /v1 only).
const adminJwt = await signAdminJwt(key, { tenantId: "acme", url: "https://rs.example.com" });
await fetch("https://rs.example.com/acme/com.example.notes/admin/reindex", { headers: { authorization: "Bearer " + adminJwt } });
// For a user: no via, no azp. The app sees kind "user-delegated" and the user id.
const t = await tokens.exchange({ app: "com.example.notes", userId: "u1" });
```

## 8. Apps calling your backend

`env.RS.host().fetch(path)` in an app sends a request to your `hostUrl` with a Rootstock token (aud `"host"`). Verify it:

```ts
import { createHostVerifier } from "@graftweb/rootstock-host";

const verifier = createHostVerifier({ url: "https://rs.example.com", tenantId: "acme" });
const call = await verifier.verifyRequest(request); // { appId, userId?, scopes, claims } or throws E_TOKEN_INVALID
```

The scopes are the host scopes you declared (`admin.putHostScopes({ "profile.read": { description: "…" } })`) that the app's grant and the user's ceiling both allow; the token may carry none, and your backend decides what to accept.

Describe the API apps reach this way, for the people and the AI writing them:

```ts
await admin.putHostApi({ format: "openapi", document: openapi }); // an OpenAPI 3.x document, or { format: "markdown", text }
```

`rootstock types --host-api gateway` then gives app authors a typed `env.RS.host()`, and `describeForAI(host, { forApp, describe, host: async () => ({ scopes: await admin.getHostScopes(), api: await admin.getHostApi() }) })` from `@graftweb/rootstock-graft/host` adds a "Host API" section to the AI's prompt. The description is at most 512 KiB; Rootstock checks no request against it.

## 9. Revoke

| To stop | Do |
|---|---|
| an app doing anything new | `admin.deleteGrant(appId)` — live tokens stop working at once |
| an app acting for a user offline | `admin.deleteConsent(userId, appId)` |
| offline rights that no longer match a user's new role | `admin.markCeilingChanged(userId)` — offline consents from before now need recording again ([Offline](auth.md#offline)) |
| everything of a user (sign-out everywhere, leaving) | `admin.revokeUser(userId)` — tokens and offline consents from before now |
| one app for a user (the user removed it, or you suspend it for them) | `admin.revokeUser(userId, undefined, [appId])` — the user's tokens for or through that app, and its offline consent, from before now |
| a leaked signing key | remove it from your JWKS; tokens already issued expire within five minutes. The steps are in [Key rotation and revocation](keys.md) |

## 10. Logs

Each app has a log: every request (method, path without the query, status, wall time, error code, kind of caller), every scheduled or queue event, what the app's worker printed with `console.*` or threw, and platform alerts (`type: "alert"`: a queue's backlog reached the manifest's `backlogAlert`; `admin.listQueues(appId)` and `admin.getUsage(appId)` show `alerting` until it falls below). Values of the app's secrets are masked. The log keeps the last 5000 entries, for at most seven days.

```ts
const page = await admin.listLogs("com.acme.notes", { limit: 50 }); // the newest 50, oldest first
const next = await admin.listLogs("com.acme.notes", { after: page.cursor }); // what came since
const one = await admin.listLogs("com.acme.notes", { requestId }); // everything about one request
```

`requestId` is the `Rootstock-Request-Id` header of the response, and the `requestId` of every error. Whether to show the log to the app's author (or to the AI writing the app) is your decision: it holds the app's own output, which may include user data.

Rootstock also prints every entry as one JSON line, `{"rootstock":"log","tenantId":…,"appId":…,…}`: on stdout under `rootstock serve`, and in Workers Logs on Cloudflare.

## 11. Usage and alerts

Rootstock meters each app: requests (with 4xx and 5xx answers and wall time), scheduled and queue events, calls of its SQL, KV, blob and queue bindings, and its outbound fetches with their bytes. Counters are kept per 5 minutes for 35 days and per day for 400 days.

```ts
const day = await admin.getMetrics("com.acme.notes", { step: "1h" }); // the last 24 hours, per hour
const month = await admin.getMetrics("com.acme.notes", { from: Date.now() - 30 * 86_400_000, step: "1d" });
console.log(month.totals.requests, month.totals.egressBytes);
```

`rootstock metrics --app com.acme.notes --since 7d --step 1d` prints the same as a table. The numbers are operational, not a ledger: a batch of counters lost with an isolate (rare) is not recounted.

To hear when an app gets busy, give Rootstock a webhook and thresholds per UTC hour or day:

```ts
const { secret } = await admin.putUsageAlerts({
  url: "https://erp.acme.com/hooks/rootstock",
  rules: [
    { id: "requests", metric: "requests", window: "1h", threshold: 100_000 }, // every app, each on its own
    { id: "crm-egress", appId: "com.acme.crm", metric: "egressBytes", window: "1d", threshold: 5e9 },
  ],
}); // secret: only in this answer (and after rotateSecret: true) — store it

// In the webhook handler:
import { verifyWebhook } from "@graftweb/rootstock-host";
const event = await verifyWebhook(secret, request); // throws unless signed with the secret in the last 5 minutes
```

Each rule calls the webhook once per window and app when the threshold is reached, with `{ type: "usage.threshold", appId, rule, windowStart, windowEnd, value }`. The circuit breaker calls it too, rules or not: `{ type: "app.suspended", appId, deployment, suspension }` when it takes an app offline, and `{ type: "app.resumed", appId, deployment }` when the app's probes pass. Any 2xx answer acknowledges it; otherwise it is retried for about a day with the same `Rootstock-Webhook-Id`, so handle each id once. New rules apply within 30 seconds.

## 12. Audit

Every change made through the admin API is recorded once it succeeded: deployments, rollbacks and promotions, the end of a canary (`canary.end`, also when the platform decided it, as actor `platform`), grants, resource decisions, secrets (the name and a fingerprint, never the value), consents, revocations, dead-letter replays, exports, and the operator's tenant registrations. Each entry says who made it (a static admin key, the tenant key by `kid`, or the operator), when, for which app, and the request id.

Apps add their own entries with `env.RS.audit({ action, target?, detail? })`: the actor is then `{ kind: "app", appId, principal, userId?, chain? }`, filled in by Rootstock from the request the app was serving. Every entry has a `source`: `admin`, `platform` or `app`.

```ts
const page = await admin.listAudit({ appId: "com.acme.notes" }); // the newest 100, oldest first
const secrets = await admin.listAudit({ action: "secret.put", source: "admin" });
const approvals = await admin.listAudit({ source: "app", action: "invoice.approve" }); // what apps recorded
```

An app's `action` is its own word, so filter by `source` as well as by `action`.

The log is append-only and keeps the last 100 000 entries of a tenant for at most 400 days; page with `after: page.cursor` or `before: page.items[0].id`.

## 13. Remove data

| To remove | Do |
|---|---|
| an app | `admin.uninstall(appId)` — it stops at once; its data (databases, KV, blobs, queues, secrets, its log) is purged when the retention period ends, unless you deploy it again before. `admin.getDataStatus(appId)` shows when |
| an uninstalled app's data, now | `admin.purgeData(appId)` — every resource any of its deployments declared. Refused while the app is installed |
| a user's data in every app | `admin.purgeUser(userId)` — each installed app gets a `purgeUser` event and deletes what it keeps about the user; the result lists `purged`, `unsupported` (the app has no handler) or `failed` per app, so retry the failed ones. Rootstock only stores per-user data as consents: delete those with `deleteConsent`, or `revokeUser` |
| a tenant | `createOperatorClient(…).deleteTenant(tenantId)` — every app is uninstalled at once; their data and the tenant's shared resources are deleted in the background, and deployments to the tenant id are refused until that is done |

## 14. Back up and restore

| Where | How |
|---|---|
| Cloudflare | Every deployment records where each SQL database and KV namespace of the app was before its migrations. `admin.restore(appId, { before: deploymentId })` brings them back to that point (up to 30 days) and redeploys the code that was active then, as a new deployment marked `restoredBefore`. Blobs, queues and secrets keep their current state. |
| Self-hosted | `rootstock backup --data <dir> --out <new dir>` copies a data directory consistently while `serve` runs; `serve --backup-dir <dir>` does it every 24 hours (`--backup-every`, `--backup-keep`). To restore, stop `serve` and start it with the backup as `--data`. A backup holds the KEK: keep it as safe as the key itself. `admin.restore` answers `E_UNSUPPORTED` here. |

`admin.export(appId)` (`rootstock export`) is the portable copy of one app's data: its databases (with the migrations they had applied), KV entries and blobs, and the names of its secrets. `rootstock import <file> --app <id>` loads such a file into an app that is not installed — the same app after an uninstall, or another app id, on this deployment or another — replacing whatever data it had; then deploy it. Deployments only run the migrations that are newer than the export. Set the secrets again: an export never holds their values.

Next: [Identity and authorization](auth.md) for the rules behind all this.
