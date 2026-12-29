# Upgrading

Rootstock keeps its data across versions: a newer server reads what an older one wrote, and moves it to a newer layout itself, as it is used. There is nothing to migrate by hand. A downgrade is not supported: once a newer version has moved data, an older one no longer finds it, so keep a copy of the data from before (on workerd, of the data directory) if you may need to go back.

Rehearse an upgrade with the drill in `packages/conformance/upgrade`: it writes data with a released version and checks it after upgrading to the checkout (see [the conformance README](../../packages/conformance/README.md#upgrade-drill)).

## From 0.5.0

Upgrade as from 0.1.0 below: the same packages, the same command or deploy, the same data directory, worker and bucket. Nothing moves. There are no new Durable Object classes.

What behaves differently ([release notes](../release-notes/0.6.0.md#upgrading-from-05)):

- A package whose manifest has `exports` or a `readFrom` binding deploys only to a 0.6 platform.
- A `sql` resource with `readFrom` has no `migrations`: code that reads every `sql` resource's migrations should skip it. Grants can hold `infra:sql:<app>/<binding>` permissions.
- `GET` and `DELETE /v1/tenants/{id}` of a tenant that is not registered answer `E_NOT_FOUND` as before, without creating the tenant's auth state.
- On Cloudflare, `rs-gateway` in `Server-Timing` carries the gateway's data center as `desc`.

## From 0.4.0

Upgrade as from 0.1.0 below: the same packages, the same command or deploy, the same data directory, worker and bucket. Nothing moves. There are no new Durable Object classes; the operator's package catalog is a registry object of its own, created when first used.

What behaves differently ([release notes](../release-notes/0.5.0.md#upgrading-from-04)):

- App answers carry the platform's `Server-Timing` entries after the app's own, and app paths where CORS applies carry `Timing-Allow-Origin: *`.
- `SqlDatabase` has `withBudget`, and `E_SQL_BUDGET_EXCEEDED` is a new error code. A test double that implements `SqlDatabase` needs the method.
- A package built with `--source` (`source/` and `provenance`) deploys only to a 0.5 platform.
- Tenants registered before have no location hint. A hint set now applies only to objects created afterwards: existing Durable Objects never move.

## From 0.3.0

Upgrade as from 0.1.0 below: the same packages, the same command or deploy, the same data directory, worker and bucket. Nothing moves. Auth's object gets tables for per-app revocations and ceiling changes and keeps the host's API description, created when first used; the audit log gets a `source` column, filled in once for existing entries. There are no new Durable Object classes, so a Cloudflare deploy adds no migration, but do redeploy with `rootstock deploy-cloudflare`: the shipped `wrangler.jsonc` sets `global_fetch_strictly_public` ([Operations](operations.md#topology)).

What behaves differently ([release notes](../release-notes/0.4.0.md#upgrading-from-03)):

- `env.RS.app()` and `env.RS.host()` after the invocation's wall clock answer `503 E_CONTEXT_EXPIRED`; they answered `403 E_FORBIDDEN`.
- Audit entries have `source` (`admin`, `platform`, `app`), and apps write entries with actions of their own: filter by `source` as well as by `action`. Their `actor` can be of the new kind `app`.
- On Cloudflare, the platform's requests to a hostname on a zone of the same account pass that zone's Worker routes, Access and WAF rules.
- `@graftweb/rootstock/testing` refuses `fts3`, `fts4` and `geopoly` tables, as the platform does.

## From 0.2.0

Upgrade as from 0.1.0 below: the same packages, the same command or deploy, the same data directory, worker and bucket. Nothing moves. Auth's object gets a table for named ceilings and the registry a table for deployment groups, created when first used. There are no new Durable Object classes, so a Cloudflare deploy adds no migration.

What behaves differently ([release notes](../release-notes/0.3.0.md#upgrading-from-02)):

- A refusal's code follows its reason (statuses stay 403). With `requireConsentForClient`, a client without the user's consent is `E_CONSENT_REQUIRED` (it was `E_FORBIDDEN`). `requireScope` of the 0.3 SDK throws `E_SCOPE_NOT_GRANTED` or `E_CONSENT_REQUIRED` when the gateway took the scope away for a grant or a consent. Every refusal has `detail.reason`, `detail.permissions`, `detail.appId` and `detail.userId`: match on `detail.reason` rather than on `E_FORBIDDEN`.
- Online consents past their `expiresAt` count as none where a consent is required.
- Assertions whose `scope` is over 16 KiB, or that name more than 32 `role:` entries, or a `role:` that is not defined, are refused with `E_ASSERTION_INVALID`. 0.2 dropped `role:` entries.
- Principals carry `target` and, when the gateway took scopes away, `denied`; host tokens carry `denied`.

## From 0.1.0

### Self-hosted

1. Stop `rootstock serve`.
2. Upgrade `@graftweb/rootstock-cli`, `@graftweb/rootstock-server` and `workerd` (the version the server's peer range asks for).
3. Start `rootstock serve` again with the same `--data`, `--url` and environment (`ROOTSTOCK_KEK`, `ROOTSTOCK_OPERATOR_KEY` and `ROOTSTOCK_ADMIN_KEYS`, if you set them; otherwise the KEK and operator key come from the data directory, as before).

`serve` now runs several workerd processes: a control process, an SQL process and the gateway's worker processes ([CLI README](../../packages/cli/README.md#processes)). They use the data directory as 0.1.0's single process did, so nothing moves for this, and `--single-process` runs one process as before. With the default `--workers 1` the gateway is on `--port` as before; with `--workers N` it listens on `--port` … `--port` + N − 1, and a reverse proxy in front spreads requests over them. The processes talk over Unix sockets in `<data>/run/`, so the data directory must be on a local file system. Watchdog events carry a `process` field.

What moves, and when:

- **KV and blob metadata.** A namespace's rows move from its one Durable Object to 16 shards, starting with its first use, in the background. Until that is done, a key is moved before it is read or written, and lists include the rows not moved yet.
- **Queues.** Messages (with their delays and attempts) and dead letters move from the app's state object to one object per queue, at the first of: a send, an admin call on the app's queues, a deployment, or the state object's next alarm (a due delivery or schedule).
- **New objects** (the app log, global rate limits, queues) start empty.

The moves are safe to interrupt: a crash or restart in the middle resumes where it stopped, without losing or repeating data. The drill checks this by killing the server while the move runs.

### Cloudflare

Upgrade `@graftweb/rootstock-cli` and `@graftweb/rootstock-server`, then deploy with `npx rootstock deploy-cloudflare`, with the same `--url`, `--name` and bucket (from a checkout of the repository, `npm run deploy:cloudflare -w packages/server` at the release tag does the same). 0.1.0's script had no `--bucket`: it used `bucket_name` from `wrangler.jsonc` (`rootstock-blobs` unless you changed it), so pass that name. The deploy adds the Durable Object classes `LogObject`, `RateLimitObject` and `QueueObject` (migrations `v2`–`v4`) and keeps the worker's secrets. The data moves as on workerd.

### What behaves differently

- **Static admin keys open `/v1` only.** 0.1.0 also accepted a key from `ROOTSTOCK_ADMIN_KEYS` on an app's paths (`<gateway>/<tenant>/<appId>/…`); now that is `401 E_UNAUTHENTICATED`: call an app with an access token or an admin JWT. A key may carry an expiry (`tenant:key:2027-01-01`); a 0.1.0 key whose text happens to end in `:` and an ISO date is now read that way. See [Key rotation and revocation](keys.md).
- **Tokens from before the upgrade stay valid** until they expire: the issuer (`ROOTSTOCK_URL`) and the signing keys do not change. Changing `--url` would invalidate them.
- **New limits apply**: global rate limits per app and per tenant, the circuit breaker (an app that keeps hitting its limits is suspended, and resumed on its own after a cooldown when probe requests pass), and the subrequest limit is counted on workerd too (default 1000 per request).
- **`@graftweb/rootstock-host`**: `listDeployments()` (0.1.0: `deployments()`) resolves to the deployment history (`{ items, active }`), `listLogs()` to a parsed page and `listDeadLetters()` to `{ items, cursor }`, which is what the gateway already answered; 0.1.0's types said a list or a raw response. `verifyWebhook()` resolves to a `WebhookEvent`: a usage alert or a circuit-breaker event (`app.suspended`, `app.resumed`); check `type` before reading the fields of one. Upgrade the host library with the server.
- **The API was renamed** for 1.0. The list follows; a host backend, CLI scripts and app code that read these need the changes.
- **Apps see the new error codes at once.** A binding error in an app that is already deployed carries the new code (`E_REQUEST_INVALID`, `E_QUOTA_EXCEEDED`) as soon as the platform is upgraded, without a new deployment of the app. Before upgrading, check app code that compares `code` with `E_INVALID_REQUEST` or `E_QUOTA`.
- **`rootstock deploy` of 0.1.0** fails while it waits for a deployment that is not active at once (it read the deployment list wrongly). Use the new CLI.

### Renamed for 1.0

These are the names 1.x keeps (see [Compatibility](compatibility.md)). Data stored by 0.1.0 (log and audit entries, deployments and their canaries, suspensions, queued webhook calls) is read with the new names and error codes; only callers change. A request that still uses an old field name where it would change a result is refused with `E_REQUEST_INVALID` rather than misread: a grant with `appPermissions` or `delegable`, a canary with `minutes`, and a policy with `accessTokenTtl` (unknown policy fields were already refused).

**Error codes**

| 0.1.0 | Now |
|---|---|
| `E_INVALID_REQUEST` | `E_REQUEST_INVALID` |
| `E_QUOTA` | `E_QUOTA_EXCEEDED` (still 507) |

**Admin API**

| Where | 0.1.0 | Now |
|---|---|---|
| `GET` resources, secrets, queues, schedules, `/v1/shared`; the answer to `PUT` resources | a JSON array | `{ items }` (`Page`; a `cursor` when a list is paged) |
| `GET /deployments` (`DeploymentHistory`) | `{ active, deployments }` | `{ items, active }` |
| grants (`AppGrant`, `PUT /grant`) | `appPermissions`, `delegable` | `app`, `delegate`, as in `rootstock.json`'s `auth.requests` |
| policy (`TenantAuthPolicy`) | `accessTokenTtl` | `accessTokenTtlSeconds` |
| canary (`CanaryOptions`, `CanaryState`) | `minutes`, `deadline` | `durationMinutes`, `deadlineAt` |
| log entries, audit entries, strikes, webhook events | `at` | `occurredAt` |
| request log entries | `via` (the calling app) | `callerApp` |
| `Suspension`, and `E_APP_SUSPENDED`'s detail | `since` | `suspendedAt` |
| `DeadLetter` | `timestamp` | `sentAt` |
| `ScheduleInfo` | `nextRun`, `lastRun` | `nextRunAt`, `lastRunAt` |
| `SharedResourceInfo.grantees[].access` | `["r"]` or `["r", "w"]` | `"r"` or `"rw"`, as in resource decisions |

Kept on purpose: `MetricsPoint.at` (the start of a metrics step, not an event time) and `UsageAlertEvent.windowStart`/`windowEnd` (the bounds of the alert's window); in the bindings and events, the Cloudflare names `QueueMessage.timestamp`, `ScheduledEvent.scheduledTime`, blob `uploaded`, `delaySeconds` and `ttlSeconds`.

**`@graftweb/rootstock-host`**: every method starts with what it does. List methods resolve to the page.

| 0.1.0 | Now |
|---|---|
| `deployments`, `resources`, `secrets`, `queues`, `deadLetters`, `schedules`, `logs`, `audit`, `sharedResources` | `listDeployments`, `listResources`, `listSecrets`, `listQueues`, `listDeadLetters`, `listSchedules`, `listLogs`, `listAudit`, `listSharedResources` |
| `secret`, `sharedResource`, `authRequests`, `dataStatus`, `suspension`, `usage`, `metrics`, `usageAlerts` | `getSecret`, `getSharedResource`, `getAuthRequests`, `getDataStatus`, `getSuspension`, `getUsage`, `getMetrics`, `getUsageAlerts` |
| `resume` | `deleteSuspension` (`DELETE /suspension`) |
| `canary` | `endCanary` |

**Bindings**: KV `list()` also answers `list_complete`, as on Cloudflare; `@graftweb/rootstock/testing`'s KV does too.

**CLI**: `--json` output of `rootstock secrets list` and `rootstock shared list` is the page (`{ items }`), as the admin API answers; `rootstock grant show` labels the user ceiling `delegate`.
