# Error codes

Every error from the gateway, the admin API and the bindings is a `RootstockError` with a stable `code`, and over HTTP the body

```json
{ "error": { "code": "E_SCOPE_NOT_GRANTED", "message": "…", "hint": "…", "detail": { }, "requestId": "…" } }
```

The `hint` says what to do; `requestId` (also the `Rootstock-Request-Id` header) finds the request in the logs. The codes, statuses and hints are `ERRORS` of `@graftweb/rootstock-protocol`; `@graftweb/rootstock-host` throws `RootstockApiError` with the same `code` and the HTTP status as `httpStatus`. A `401` also carries `WWW-Authenticate: Bearer`.

New codes may come in minor releases ([Compatibility](compatibility.md)): handle a code you do not know by its HTTP status. The Graft integration (`@graftweb/rootstock-graft`) adds codes of its own, which are not in this list: in an app, `backend(app).fetch` rejects with Graft's `E_ACCESS_DENIED` (the host's proxy refused the call), `E_MESSAGE_TOO_LARGE` (a request body over the proxy's limit), `E_ABORTED` or `E_REMOTE` (no token, or the gateway unreachable). An answer from the gateway, errors included, arrives as a response with one of the codes below.

## Identity and authorization

The three refusals for a missing permission (`E_FORBIDDEN`, `E_SCOPE_NOT_GRANTED`, `E_CONSENT_REQUIRED`) carry the same `detail`: `permissions` (full names), `appId`, `userId` and `reason` (`ceiling`, `grant`, `consent`, or `principal`: the target does not offer it to this kind of caller, `detail.principal`); with several reasons, the consent is reported first, then the grant, then the ceiling, then the kind of caller. The code follows the reason, except offline: a missing offline grant is `E_CONSENT_REQUIRED` with `reason: "grant"`. See [When a permission is missing](auth.md#when-a-permission-is-missing).

| Code | HTTP | When | What to do |
|---|---|---|---|
| `E_UNAUTHENTICATED` | 401 | No credentials, or admin/operator credentials that are unknown, expired, replayed or for no registered tenant; a static admin key on an app path. | Send `Authorization: Bearer` with an access token or an admin JWT (apps), an admin JWT or key (admin API), the operator key (`/v1/tenants`). |
| `E_TOKEN_INVALID` | 401 | An access token whose signature, issuer, audience (another app, or `host`), tenant or lifetime does not check out, or that was revoked (`POST /v1/users/{id}/revoke`); admin credentials of another tenant on an app path. | Get a new token for this app. A proxy that caches tokens should retry once with a fresh one, as `rootstockProxy` does. |
| `E_ASSERTION_INVALID` | 400 | `POST /v1/token`: the assertion is not signed by a key of the tenant's JWKS, its issuer is unknown, `aud` is not `"rootstock"`, it expired or lives over 300 s, its `jti` was used, it is bound to another `target`, or it was signed before the user's revocation; its `scope` is over 16 KiB (`detail.limit`), names more than 32 named ceilings, or one that does not exist (`detail.ceilings`). | Sign a fresh assertion per exchange (`signAssertion` does), with a kid the tenant registered; check clocks. Sign a large ceiling as a named one (`role:<name>`). |
| `E_FORBIDDEN` | 403 | Nothing is left of the target's scopes for this principal: the user's ceiling or the principal type allows none (`detail.reason: "ceiling"` when the ceiling took them, `"principal"` when the target offers this kind of caller none); a worker's `requireScope` for a scope the principal lacks; or the tenant's policy refuses the client (anonymous, without a source app, `via: "direct"`). Also a write or an `exec()` through a `readFrom` binding (a write is rolled back), or a read of an app's database that its active manifest does not export. | Declare the scope for the right `principals`; widen the ceiling the host signs; or change the policy. |
| `E_SCOPE_NOT_GRANTED` | 403 | The user's ceiling allowed scopes that the source or calling app's grant does not (`detail.reason: "grant"`); `detail.notGranted` lists them by local name, `detail.permissions` by full name. Or a deployment with `requireGrant` whose package asks for more than the grant has (`detail.missing`, as in auth-requests); nothing was switched. | The host grants them (`delegate` for users, `app` for the app itself); `GET /v1/apps/{id}/auth-requests` shows what the app asked for, `GET /v1/apps/{id}/packages/{digest}/auth-requests` what a package not deployed yet asks for; deploy with `grant` to decide both at once. |
| `E_CONSENT_REQUIRED` | 403 | The user has not consented to `detail.permissions` for `detail.appId` (`detail.reason: "consent"`). Or `env.RS.asUser` (`detail.offline: true`) without the app's offline grant (`reason: "grant"`), or without the user's offline consent, or with one expired or older than the user's revocation. | Ask the user and record the consent (`PUT /v1/users/{userId}/consents/{appId}`, with `offline: true` for offline calls); grant `offline`. |
| `E_CHAIN_TOO_LONG` | 508 | An app-to-app request went through more than four apps. | Flatten the calls; an app should not relay a request through a long chain. |

## Apps and deployments

| Code | HTTP | When | What to do |
|---|---|---|---|
| `E_NOT_FOUND` | 404 | No such tenant, app, path, grant, consent or secret; the tenant has no `hostUrl` for `env.RS.host()`. | Check the ids; register `hostUrl` with the tenant. |
| `E_NO_DEPLOYMENT` | 503 | The app has no active deployment (requests, token exchange, auth-requests), or the app a `readFrom` binding reads has none. | Deploy a package. |
| `E_APP_SUSPENDED` | 503 | The circuit breaker took the app offline: too many wall-clock timeouts or limit errors within a window, or repeated restarts of a self-hosted process attributed to it. `detail` has `suspendedAt`, `reason`, `level` and `retryAt`, when probes may start; `GET /v1/apps/{id}/suspension` lists the strikes. Requests, App → App calls and platform events are refused, except the few that run as probes after the cooldown. | Wait: after `retryAt` the app is resumed on its own once its probes pass. Or fix the app and deploy again (any new deployment or rollback clears the record), or resume it as it is with `DELETE /v1/apps/{id}/suspension`. |
| `E_CONFLICT` | 409 | A write with a stale `If-Match` revision (grants, and a deployment's `grant.ifMatch`) or `expectedActive` (deployments); a deployment or rollback while another deployment or a canary of the app runs (for a deployment group, `detail.appId` names the app; no app began); `POST /canary` with no canary running; an issuer another tenant registered; deleting a shared resource that grants still name; a purge of the app's data in progress; purging the data of an installed app; deploying to a tenant that is being deleted. | Read again and retry with the current revision; revoke the grants first, or delete with `force`; uninstall the app before purging its data; wait for the purge or the tenant deletion to finish. |
| `E_UNSUPPORTED` | 501 | A point-in-time restore on a platform without point-in-time recovery (self-hosted workerd). | Restore a backup of the data directory instead (`rootstock backup`). |
| `E_UPGRADE_REQUIRED` | 426 | The backend no longer supports the front end's version. | The host updates the app's front end. |

## Packages and migrations

| Code | HTTP | When | What to do |
|---|---|---|---|
| `E_MANIFEST_INVALID` | 422 | `rootstock.json` does not validate; `detail` lists each issue with its path. | `rootstock check` reports the same issues locally. |
| `E_PACKAGE_INVALID` | 422 | The digest does not match the content, a file is missing or has a bad path, or `provenance.source.digest` does not match the files under `source/` (`detail.actual`). | Upload what `rootstock build` produced, with the digest it printed. |
| `E_MIGRATION_FAILED` | 422 | A migration failed; nothing was switched. | Fix the new migration and deploy again. Never edit one already applied. |
| `E_MIGRATION_CHANGED` | 422 | A migration that was already applied was edited, removed or reordered. | Add a new migration instead; `rootstock check --against` catches this. |
| `E_DEPLOY_CHECK_FAILED` | 422 | The new deployment failed its smoke check after its migrations: loading the worker threw or hung, or its health handler answered with something other than a 2xx or 404, or took over 10 s. Nothing was switched; the migrations stay applied. `detail` has `status` and `cause`, and the app's log has the `health` event with the exceptions it logged. | Fix the code and deploy again. Migrations must be compatible with the active code (expand/contract), as during any switch. |
| `E_CANARY_FAILED` | 422 | In a deployment's `error`: its canary served more failed requests (5xx, timeouts, limit errors) than `maxErrorRate` allows, or an admin aborted it, or the app was uninstalled. The active deployment stayed. | Read the deployment's `canary` counts and the app's log for the canary deployment's id, fix, and deploy again. |
| `E_SCHEMA_MISMATCH` | 409 | A rollback to a package that expects an older schema than the database has. | Roll forward, or pass `allowSchemaMismatch` if the old code tolerates the new schema. |
| `E_SECRET_MISSING` | 422 | A secret the manifest marks `required` is not set. | `PUT /v1/apps/{id}/secrets/{name}` before deploying. |

## Bindings and limits

| Code | HTTP | When | What to do |
|---|---|---|---|
| `E_SQL` | 400 | A SQL statement failed; `detail.cause` has SQLite's message. In a batch, `detail.index` is the statement; a batch rolled back because an expectation did not hold has `detail.failedExpectation` (`{ index, changes or rows, actual }`). | Fix the statement; for an expectation, the condition it checks did not hold: nothing was written. |
| `E_SQL_BUDGET_EXCEEDED` | 400 | A statement of a database from `db.withBudget({ rowsRead })` read more rows than that; `detail.budget` and `detail.rowsRead` (and in a batch `detail.index`). Its writes, or the batch's, were rolled back. | Add an index, narrow the query or page through the rows; or give a larger budget. |
| `E_SQL_TX_UNSUPPORTED` | 400 | `BEGIN`, `COMMIT` or `SAVEPOINT` in a statement. | Put the statements in one `db.batch([...])`, which is atomic; use conditional updates for optimistic concurrency, and `expect` to roll the batch back when one of them changes no row. |
| `E_QUOTA_EXCEEDED` | 507 | A write would take a resource over its quota; a SQL write is rolled back. | Delete data (deleting works over the quota), or the host raises the quota in its resource decision. |
| `E_EGRESS_DENIED` | 403 | `fetch()` to an origin the host did not grant. | List it in `egress` in `rootstock.json`; the host grants `net:<origin>`. |
| `E_RATE_LIMITED` | 429 | Too many requests: `detail.limit` names the bucket (`app`, `anonymous`, `caller`, `anonymousCaller`, `token`, `admin`, `failure`; for `env.RS.audit`, `audit` and `auditCaller`). | Retry after `Retry-After` (also `detail.retryAfter`, seconds). |
| `E_LIMIT_EXCEEDED` | 503 | The worker went over a time, memory or subrequest limit. | Do less per request; move work to a queue. |
| `E_CONTEXT_EXPIRED` | 503 | `env.RS.app()` or `env.RS.host()` after the invocation's wall clock (30 s to a request's headers, 10 min for an event): from a streamed response that goes on, a `waitUntil`, or a handle kept in a global. `detail.expiredAt` says when it ended. | Call other apps and the host before answering; the bindings still work in a long stream; hand longer work to a queue. |
| `E_PAYLOAD_TOO_LARGE` | 413 | The request body is over the tenant's limit. | Upload large files in parts, or directly to a blob binding. |

## Requests

| Code | HTTP | When | What to do |
|---|---|---|---|
| `E_REQUEST_INVALID` | 400 | A malformed admin or token request: not JSON, wrong field types, a bad app id, user id or `If-Match`. | The message says which field. |
| `E_INTERNAL` | 500 | A bug or an outage in the platform. | Report it with the `requestId`. |
