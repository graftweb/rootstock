# Operations

Running Rootstock in production: the topology, what to set up before tenants depend on it, keys, backups, monitoring,
the circuit breaker, upgrades, capacity and sizing for business apps, and what to do in an incident. Each section links to the guide or design
section with the details instead of repeating them.

## Topology

The same build runs in two ways ([design §1](../design/en/README.md)).

**Cloudflare.** One Worker (`packages/server`) with its Durable Objects, an R2 bucket for blobs, the Analytics Engine
dataset `rootstock_usage` and Workers Logs. It needs the Workers Paid plan (Worker Loader). Deploy it with
`npx rootstock deploy-cloudflare --url https://<gateway>` (with `@graftweb/rootstock-cli`, `@graftweb/rootstock-server`
and `wrangler` installed), plus `--domain` and `--app-origin` as needed (see [the server README](../../packages/server/README.md)). A staging deployment is a second Worker with its own name
and its own bucket (`--name`, `--bucket`). Never share a bucket between deployments.

**Self-hosted.** One `rootstock serve` per data directory: a Node process that writes the workerd configurations
(`<data>/workerd-*.capnp`) and supervises the workerd processes, each under its own watchdog: a control process (the
registry, auth, KV, queues, logs and rate limits), an SQL process (every app's databases) and `--workers N` worker
processes (the gateway and the apps' workers) on ports `--port` … `--port` + N − 1 ([CLI README](../../packages/cli/README.md#processes)).
They share the Durable Objects (SQLite files under `<data>/do`) and the blobs (`<data>/blobs`), and talk over Unix
sockets in `<data>/run/`; `--single-process` runs all of it in one process. It scales up, not out: never start two
servers on the same data directory. With `--workers 2` or more, the reverse proxy spreads requests over the ports. Run it under a service manager, behind a reverse proxy that
terminates TLS:

```ini
# /etc/systemd/system/rootstock.service
[Service]
User=rootstock
WorkingDirectory=/srv/rootstock
# ROOTSTOCK_URL, ROOTSTOCK_KEK, ROOTSTOCK_OPERATOR_KEY, …; mode 600
EnvironmentFile=/etc/rootstock/env
ExecStart=/srv/rootstock/node_modules/.bin/rootstock serve --data /var/lib/rootstock --port 8787
Restart=always
```

`serve` listens on `127.0.0.1` by default; keep it there. Its watchdogs restart a stuck process and give up (exit 1)
after five failed starts in a row of one process, so the service manager covers the rest ([cli README](../../packages/cli/README.md#watchdog)).

**Names**, whichever the platform:

- **The gateway URL** (`ROOTSTOCK_URL`, `--url`) is the tokens' issuer and the audience of admin JWTs. Choose the final
  one before going live: changing it invalidates every token issued so far.
- **The gateway's origin hosts no trusted page.** Every app is served on it, sandboxed and without cookies.
- **App origins** (optional) are a domain of their own, a different site from your host and from the gateway: see
  [App origins](app-origins.md). With Graft, its runtime origin is yet another domain.
- **The host's URL** (a tenant's `hostUrl`, where `env.RS.host()` calls go). On Cloudflare, Rootstock's Worker
  calls it with `fetch()`, and Cloudflare refuses a Worker's request to a `*.workers.dev` Worker of the same account
  (error 1042, which reaches the app as a 404). A host that runs on Workers in the same account needs either a custom
  domain (a Custom Domain or a route on your zone) as its `hostUrl`, or a **service binding**: deploy with
  `rootstock deploy-cloudflare --service https://erp.example.com=erp-host`, and the platform's requests to that
  origin (its `hostUrl`, a `jwksUri` there, webhooks and granted egress to it) go to the Worker `erp-host` through a
  binding instead of `fetch()`, with the same URL and headers. The tenant registers the origin as usual. A host
  anywhere else, or self-hosted Rootstock, has no such restriction.
- **Hosts on the same zone.** Rootstock's Worker runs with the compatibility flag `global_fetch_strictly_public`, so
  its `fetch()` (to a `hostUrl`, a `jwksUri`, a webhook, and an app's granted egress) goes out as a request from the
  Internet would. A `hostUrl` on a zone of the same account, even the zone the gateway is on (`rootstock.example.com`
  calling `erp.example.com`), passes that zone's Worker routes, Access and WAF rules. Without the flag, Cloudflare sends a
  Worker's request for a same-zone hostname straight to the zone's origin, bypassing its routes: for a hostname served
  only by a Worker route behind a placeholder DNS record (`100::`), that request fails. The flag is in the shipped
  `wrangler.jsonc` from 0.4.0: redeploy an older deployment with `rootstock deploy-cloudflare`.

## Reverse proxy and TLS (self-hosted)

[App origins](app-origins.md#self-hosted) has a Caddy and an nginx configuration. What matters in either:

- **Keep the `Host` header**: app origins are matched by host name.
- **The client's address**: set `ROOTSTOCK_CLIENT_IP_HEADER` to a header the proxy writes itself. With nginx,
  `proxy_set_header X-Real-IP $remote_addr` and `x-real-ip`. With Caddy, `x-forwarded-for`, of which Rootstock takes
  the last item. Without it, nothing is counted per address: anonymous callers share the app's total, and failed
  authentications are not slowed down ([design §8.1](../design/en/README.md)). The proxy must be the only way in, or
  clients can set the header themselves.
- **Bodies**: app requests up to 100 MB, package uploads up to 10 MB (`client_max_body_size 100m`). Do not buffer
  requests or streamed responses (`proxy_request_buffering off`, `proxy_buffering off`): app responses and exports
  stream.
- **Header size**: every app request carries an access token in `Authorization`, about 4/3 of the ceiling the host signed plus 450 bytes, so up to some 22 KB for the largest assertion Rootstock accepts (16 KiB of scope). nginx allows 8 KB per header line by default (`large_client_header_buffers 4 8k`): about 5.5 KB of ceiling, or some 250 entries. Either raise it (`large_client_header_buffers 4 32k`) or have the host sign named ceilings (`role:<name>`, [Identity and authorization](auth.md#named-ceilings-and-token-size)), which keep a token under 1 KB however large the role. A proxy that refuses a header answers 400 or 431 before Rootstock sees the request.
- **Timeouts**: an app has 30 s to answer with its headers. An export (`GET /v1/apps/{id}/export`) streams for as long
  as the data takes, so the read timeout must allow pauses between chunks, not the whole transfer.
- **Certificates**: the gateway's name, and `*.<app origins domain>` (a DNS challenge) if you use app origins. Renew
  them automatically and watch their expiry.

## Where a tenant's data lives (Cloudflare)

Each of a tenant's apps keeps its database, KV and blob metadata, queues and logs in Durable Objects, and every call
from an app goes to them ([round trips](getting-started-app.md#4-bindings)). Cloudflare creates an object near the
request that first used it and never moves it. Without a hint, that is near whoever registered the tenant or ran its
first deployment, which may be far from the people who use the apps. Give a tenant whose users are in one region a
location hint when you register it:

```ts
await operator.putTenant("acme", { issuer, jwks, hostUrl, location: { hint: "weur" } });
```

The hint is one of Cloudflare's: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr`, `me`. Only the operator sets it.

- It applies to the objects created from then on: the tenant's registry and auth state when it is registered, an
  app's objects at its first deployment or first use. Objects that exist already stay where they are, so set the hint
  when you register the tenant. Changing it later moves nothing.
- A registration is replaced as a whole: a `PUT` without `location` clears the hint for objects created after it.
- **A tenant id that was used before keeps its places.** Objects are named after the tenant and its apps, so a tenant
  deleted and registered again under the same id finds its old objects, wherever they were created, whatever its
  new hint says. Register a tenant you want elsewhere under an id that was never used.
- Check where a tenant's objects run with `operator.getPlacement(tenantId, [appId])`
  (`GET /v1/tenants/{id}/placement?app=<appId>`). It returns the data center of the gateway that answered, of the
  tenant's registry and auth state, and of each SQL database of the apps named, as the objects' own requests see it.
  A host Worker that calls the gateway through a service binding gets the same answer: the deployment's
  configuration says it runs on Cloudflare (\`ROOTSTOCK_PLATFORM\`), since such requests carry no \`request.cf\`.
  Keep that variable when you write your own Wrangler configuration.
  Every answer on an app path also names the gateway's data center in `Server-Timing` (`rs-gateway;desc="FRA"`):
  `rs-sql` is the round trips from there to the databases.
- It is a hint, not a guarantee of where data is stored (no jurisdiction).
- Self-hosted, there is one place, and the hint is ignored.

## Keys and secrets

| Setting | Self-hosted | Cloudflare |
|---|---|---|
| `ROOTSTOCK_KEK` | environment; otherwise generated into `<data>/kek` on the first run | Worker secret, generated by the first deploy |
| `ROOTSTOCK_OPERATOR_KEY` | environment; otherwise `<data>/operator-key` | Worker secret, generated by the first deploy |
| `ROOTSTOCK_ADMIN_KEYS` (optional) | environment | Worker secret (`wrangler secret put`) |

- **Keep the KEK apart from the data.** It seals every app secret and Rootstock's signing keys, and it cannot be
  rotated in this release ([keys](keys.md#the-kek)). The KEK with a copy of the data opens every secret, and data
  without its KEK has unreadable secrets and signing keys. In production, pass it in the environment from a secret
  store, so that it is not in the data directory. The workerd configurations (`<data>/workerd*.capnp`) are regenerated
  on every start and hold the KEK and operator key in clear text (mode 600): leave them out of backups (`rootstock
  backup` does), or protect them like the KEK.
- **Cloudflare**: the first deploy writes the generated values once to `.rootstock/cloudflare-<name>.secrets.json`
  (mode 600). Move them to your secret store, and delete the file.
- **Rotation and leaks**: [Key rotation and revocation](keys.md) is the runbook for every key.

## Configuration

Besides the keys, the settings for production. Self-hosted, they are environment variables of `rootstock serve`, or
the flags named. On Cloudflare, they are `vars` in your copy of `packages/server/wrangler.jsonc` (applied on deploy) or
Worker secrets (kept across deploys).

| Variable | Default | What |
|---|---|---|
| `ROOTSTOCK_URL` (`--url`) | `http://localhost:<port>` | the public gateway URL and token issuer (above) |
| `ROOTSTOCK_CLIENT_IP_HEADER` | none (Cloudflare: `cf-connecting-ip`) | the header with the client's address (above) |
| `ROOTSTOCK_APP_ORIGIN` (`--app-origin`) | none | the app origins template, `https://{key}.<domain>` |
| `ROOTSTOCK_RATE_LIMITS` | below | JSON overrides of the rate limits; an invalid value fails every request with `E_INTERNAL`, so that it is noticed |
| `ROOTSTOCK_BREAKER` | below | JSON overrides of the circuit breaker; an invalid value is logged and the defaults apply |
| `ROOTSTOCK_AUTH_CACHE_MS` | `2000` | how long an isolate caches grants, consents and revocations: the delay before a revocation applies to tokens already issued |
| `ROOTSTOCK_RETENTION_DAYS` (`--retention-days`) | `30` | how long an uninstalled app's data is kept; `0` keeps it until it is purged by hand |
| `ROOTSTOCK_SERVICE_ORIGINS` (`deploy-cloudflare --service`) | none | JSON, `{ "<origin>": "<binding>" }`: origins the platform's own requests reach through a service binding of its Worker instead of `fetch()` (above); an invalid value fails those requests with `E_INTERNAL` |

## Backups and restore

**What holds state.** Self-hosted, everything is in the data directory: `do/` (one SQLite database per Durable
Object: registries, auth, app databases, KV, queues, logs, audit) and `blobs/`, plus the KEK and operator key if they
were generated there. On Cloudflare it is the Durable Objects' storage, the R2 bucket and the Worker's secrets.

**Self-hosted backups.** Copy the whole data directory consistently: stop the service and copy it, or take an atomic
snapshot of its filesystem (LVM, ZFS, btrfs) while it runs. SQLite recovers from a crash-consistent snapshot as it
does from a power cut. Do not copy file by file while it runs: `do/` and `blobs/` would come from different moments.
Keep the KEK in its own store (above), and keep at least one copy from before every upgrade, because a downgrade is
not supported ([upgrading](upgrading.md)).

**Restore** replaces everything, every tenant at once: stop the service, put the copy in place, start it with the
same KEK and the same `--url`. Everything after the copy is gone: deployments, grants, revocations, the audit entries.
Re-apply revocations made since (`admin.revokeUser`), and tell the tenants.

**One app.** `admin.export(appId)` (`GET /v1/apps/{id}/export`) streams a ZIP of an app's databases as SQL, its KV,
its blobs and the names of its secrets ([design §10.8](../design/en/README.md)). It is the way to keep an app's data
outside the platform, and on Cloudflare the only backup Rootstock offers: there is no import endpoint, so loading an
export back is done by hand (a migration or a job of the app). Shared resources belong to the tenant and are not in
an app's export.

**Rehearse it.** Restore the latest copy into a scratch directory and start it on another port with the same KEK and
URL, then check that it answers and has its tenants:

```sh
ROOTSTOCK_KEK=… ROOTSTOCK_OPERATOR_KEY=… rootstock serve --data /tmp/restore --port 9787 --url https://<gateway> --no-watchdog &
curl -s http://127.0.0.1:9787/                      # {"rootstock":1}
curl -s -H "Authorization: Bearer $ROOTSTOCK_OPERATOR_KEY" http://127.0.0.1:9787/v1/tenants/<tenant>   # its registration
```

For upgrades, the drill in `packages/conformance/upgrade` writes data with a released version and checks it after
the upgrade ([conformance README](../../packages/conformance/README.md#upgrade-drill)).

## Monitoring

- **Health**: `GET /` answers `{"rootstock":1}` from the gateway. `GET /.well-known/jwks.json` also goes through the
  auth Durable Object, so a stuck object shows. Probe both from outside, through the proxy.
- **Logs**: every app log entry is also one JSON line, `{"rootstock":"log","tenantId",…}`, on stdout under `serve`
  and in Workers Logs on Cloudflare. Collect them there, rather than polling each app's log, which keeps 5000 entries
  for seven days ([getting started: host §10](getting-started-host.md#10-logs)). Alert on:
  - entries of type `alert` (a queue backlog reached its `backlogAlert`);
  - `exception` entries and 5xx answers rising;
  - self-hosted, the watchdog's events on stderr (`"source":"rootstock-watchdog"`): `restarting`, `attributed`,
    `suspended`, `gave-up`;
  - `{"rootstock":"tenant-deleted",…}`, the operator's record of a tenant deletion;
  - `{"rootstock":"error",…}` on stderr (Workers Logs on Cloudflare), one line for each `500 E_INTERNAL` the platform
    answered itself, with the request id, method, path and cause.
- **Server-Timing**: every answer on an app path says where its time went, after the app's own entries:
  `rs-app` (the app's worker, to its response headers), `rs-sql`, `rs-kv`, `rs-blob`, `rs-queue` (the app's calls of
  that kind, `dur` their round trips added up and `desc` how many), and `rs-gateway` (the whole time at the gateway,
  the app included; on Cloudflare `desc` is its data center). `rs-gateway` − `rs-app` is the platform's own share. Browsers read them from any origin
  (`Timing-Allow-Origin: *`). On Cloudflare the clock moves only on I/O, so a worker's pure computation does not show.
- **Metrics**: per app with `admin.getMetrics()` or `rootstock metrics`, kept per 5 minutes for 35 days and per day for
  400. On Cloudflare the same counts go to the Analytics Engine dataset `rootstock_usage` (index `<tenant>/<app>`),
  for dashboards across apps and tenants. They are operational numbers, not a billing ledger.
- **Usage alerts**: each tenant can register a signed webhook with thresholds per hour or day
  ([getting started: host §11](getting-started-host.md#11-usage-and-alerts)). That is the tenant's tool; as the
  operator, alert on the logs and metrics above.
- **Audit**: each tenant's changes are in `GET /v1/audit`, with the entries its apps write (`source=app`) (100,000 entries for 400 days; export them to keep more).
  Watch for actions you did not expect: `tenant.put` (a changed issuer or JWKS hands a tenant to someone else),
  `policy.put`, `secret.put`, `grant.put`, and `app.suspend` by `platform`.

## The circuit breaker

An app whose invocations keep hitting the wall-clock limit or a platform limit, or that a self-hosted watchdog
blames for two restarts, is suspended. It then gets `503 E_APP_SUSPENDED` for its requests, app-to-app calls and
events ([design §8.4](../design/en/README.md)). Defaults: 10 timeouts or limit errors within 5 minutes, at most 3 of
them from any one caller, or 2 attributed restarts within an hour. `ROOTSTOCK_BREAKER` changes them:

```json
{"strikes":10,"windowSeconds":300,"perCaller":3,"restarts":2,"restartWindowSeconds":3600,
 "cooldownSeconds":[300,900,3600],"probes":3}
```

`0` turns a group off. A suspension is not permanent. After the cooldown (5 minutes the first time, then 15, then
60 for every further one) the next invocations are let through as probes. When `probes` of them succeed, the app
resumes and its level resets; when one of them strikes, it is suspended again at the next level. `E_APP_SUSPENDED`
carries the level and `retryAt` (null while probes run).

What counts:

| Event | Counts |
|---|---|
| Wall-clock timeout while the app's own code runs, including waits on SQL and on outbound `fetch` | yes |
| Limit error raised in the app's isolate (subrequests, CPU, memory) | yes |
| Restart a self-hosted watchdog attributes to the app | yes (restart group) |
| More than 3 strikes from one caller within the window (users by subject, anonymous requests as one caller; events are not capped) | no, beyond the third |
| Loading the app (cold start, first build of a deployment) | no |
| Timeout while waiting on KV, blobs, queues, `env.RS`, another app or the host's backend | no |
| Limit or internal errors from those platform calls | no |
| Callee timeout in an app-to-app call when the caller's deadline left it less than 10 seconds | no |

Every suspension and resumption is written to the app's log as an alert (`type: "alert"`, resource `breaker`), printed as a
`{"rootstock":"alert",…}` line, and sent to the tenant's webhook as `app.suspended` or `app.resumed`.

When an app is suspended:

1. `admin.getSuspension(appId)` lists the level, `retryAt`, probe progress and the strikes (kind, caller, deployment,
   request id). Read those requests in the app's log (`admin.listLogs(appId, { requestId })`).
2. Fix it and deploy, or roll back: any new deployment or rollback clears the record. To resume it unchanged without
   waiting for the probes, `admin.deleteSuspension(appId)` (`DELETE /v1/apps/{id}/suspension`).
3. Queue messages wait meanwhile without using up their attempts and are delivered once the app is back; scheduled
   runs that fell in the suspension were skipped.

Self-hosted, an app with an endless loop holds up its worker process until the watchdog restarts it, and an unbounded
query holds up the SQL process (every app's SQL). Every request in flight there fails, from every tenant, so two
attributions within an hour are enough to suspend it. With `--workers 2` or more, the other worker processes go on
serving meanwhile. On a shared server,
make sure every watchdog `attributed` event gets a look.

## A package catalog for many tenants

Each tenant stores the packages it uploads. When the same apps run for many tenants, upload each version once to the
catalog instead, with the operator key, and let the tenants deploy it from there:

```ts
const operator = createOperatorClient({ url, operatorKey });
await operator.putCatalogPackage(digest, zip);       // the checks of any upload; idempotent
await operator.listCatalogPackages();                // { items: [{ digest, appId, version, size, createdAt }] }, newest first
```

A tenant deploys `{ digest: "catalog:<digest>" }` (in a deployment group too), or takes the package first with
`admin.takeCatalogPackage(appId, digest)` to see what it asks for (`getPackageAuthRequests`) before deploying it by
its digest. Its registry then records the package without its files, which stay in the catalog: rollbacks, downloads
and restarts read them from there. A tenant gets only packages from the catalog, never another tenant's, and only for
the app the manifest names. There is no tenant API to list the catalog: tell tenants the digests.

The catalog keeps every package (a tenant's deployment may still run it), so put only releases in it, not every build.
Its operations are not in any tenant's audit log; a tenant taking a package is (`package.upload`, target
`catalog:<digest>`).

## Upgrading the platform

[Upgrading](upgrading.md) lists what moves and what behaves differently in each version. The procedure:

1. Read the release notes, and run the upgrade on staging first: on Cloudflare a staging Worker with its own bucket,
   self-hosted a restored copy (above). The upgrade drill covers the data moves.
2. Back up (self-hosted: a copy of the data directory). There is no downgrade: once a newer version has moved data,
   an older one does not find it.
3. Upgrade. Self-hosted: stop, upgrade `@graftweb/rootstock-cli`, `@graftweb/rootstock-server` and `workerd`, then start
   with the same data, URL and environment. On Cloudflare: upgrade `@graftweb/rootstock-cli` and `@graftweb/rootstock-server`,
   then `rootstock deploy-cloudflare` with the same `--url`, `--name` and `--bucket`.
4. Check: health, a request to an app, the logs for errors.

**Rolling back the platform** means restoring the backup from step 2 with the previous version. On Cloudflare,
`wrangler rollback` brings back the code but not Durable Object migrations or data already moved, so verify a release
with migrations on staging first. Rolling back one app's code is the tenant's business: `rootstock rollback`, or a
canary (`rootstock deploy --canary`) that rolls itself back.

## Capacity and limits

| Limit | Default | Change |
|---|---|---|
| Requests per app (`app`); without credentials (`anonymous`) | 100/s, burst 200; 20/s, burst 40 | `ROOTSTOCK_RATE_LIMITS` |
| Per caller of an app (`caller`); per address without credentials (`anonymousCaller`) | 50/s, burst 100; 5/s, burst 10 | `ROOTSTOCK_RATE_LIMITS` |
| Token exchanges per tenant (`token`); admin API (`admin`) | 100/s, burst 200; 50/s, burst 100 | `ROOTSTOCK_RATE_LIMITS` |
| Failed authentications per address (`failure`) | 1/s, burst 20 | `ROOTSTOCK_RATE_LIMITS` |
| Audit entries an app writes (`audit`); for one caller of it (`auditCaller`) | 20/s, burst 100; 2/s, burst 20 | `ROOTSTOCK_RATE_LIMITS` |
| Wall clock: requests (to the headers); events | 30 s; 10 min | — |
| Subrequests per invocation | 1000 | the app's `limits.subrequests` |
| Request body; package upload | 100 MB; 10 MB | — |
| Assertion scope, exchange narrowing, one named ceiling; named ceilings per assertion; per tenant | 16 KiB; 32; 1000 | — |
| Log; metrics | 5000 entries, 7 days; 35 days of 5-minute and 400 days of daily buckets | — |

For example, `ROOTSTOCK_RATE_LIMITS='{"app":{"rate":500,"burst":1000}}'` for a deployment with busy apps. For
one busy app instead, raise its ceiling with `PUT /v1/tenants/{t}/apps/{a}/rate-limit-ceiling` (operator key,
`{ "app": { "ratePerSecond": 1000, "burst": 2000 } }`); its tenant then sets the app's own limits up to it with
`PUT /v1/apps/{a}/rate-limits`. A `"ceiling"` key in `ROOTSTOCK_RATE_LIMITS` raises the ceiling of every app. A
rate-limited answer (`429 E_RATE_LIMITED`) names its bucket in `detail.limit`, which tells whether to raise a limit
or to talk to a tenant. Global buckets are exact on both platforms. Per-caller buckets are exact on one worker process, while
with `--workers N`, and on Cloudflare with N isolates, a caller can get up to N times its share ([design §8.1](../design/en/README.md)).

Self-hosted, the worker processes run every app, and one SQL process every database. CPU is the first limit, and nothing bounds an app's CPU time but
the wall clock and the watchdog. Watch the machine's CPU and disk, and leave room on the disk for SQLite to grow.
Uninstalled apps keep their data for `ROOTSTOCK_RETENTION_DAYS`.

## Sizing for business apps

The defaults above suit a tenant with a few apps and light traffic. A business deployment, such as an ERP with dozens
of apps and hundreds of people at work at once, needs some of them raised, and a few planned around. These are
starting points to adjust against the metrics and the `429` answers, not measured capacities. Size for the busy hour,
not the daily average.

**Requests.** Most apps' calls come from people clicking through screens. One screen is a few requests, so a person at
work averages well under 1 request per second to any one app. The per-caller bucket (`caller`, 50/s, burst 100) covers
that. The per-app total is what runs out first.

| What | How to size it | Suggested start |
|---|---|---|
| `app` of an app many people use (orders, inventory) | people active in the busy hour × requests per person per second × 2 | 300/s, burst 600 for some 300 people at once |
| `app` of an app other apps call (customers, products, prices) | the sum of its callers' rates: calls through `env.RS.app()` count against the target's total, once per hop and per item of a fan-out | as much as its callers' totals together |
| `caller` | leave it, unless one user's automation (an import, a sync) is meant to go faster | 50/s, burst 100 |
| `anonymous`, `anonymousCaller` | webhooks and public pages only | the defaults |
| `token` (per tenant) | users × apps they use in a token's lifetime ÷ `accessTokenTtlSeconds` (300 s). The host's token client caches tokens until 30 s before they expire | the default for 500 users of 10 apps (about 20/s) |
| `admin` (per tenant) | deployments, grants and consents. Bulk work (consents for every user, a migration of many apps) should go at a steady pace | the default, with bulk work held under 50/s |
| `audit`, `auditCaller` (`env.RS.audit`) | one entry per business action, not per request | the defaults (20/s for an app, 2/s for one user) |

**How the limits fit together.** The operator sets how far each limit may go, and the tenant sets each app's own
limits within that:

1. The operator sets the platform's defaults and ceilings in `ROOTSTOCK_RATE_LIMITS`. For a business deployment, keep the
   defaults and raise the ceiling, so that tenants can raise their busy apps themselves:
   `{"ceiling": {"app": {"rate": 1000, "burst": 2000}, "caller": {"rate": 100, "burst": 200}}}`.
2. For one app that needs more, the operator sets that app's ceiling with `PUT /v1/tenants/{t}/apps/{a}/rate-limit-ceiling`.
3. The tenant sets the app's limits up to its ceiling with `PUT /v1/apps/{a}/rate-limits` (host client:
   `admin.putRateLimits`), and `GET` shows what applies.

Lowering a ceiling also lowers the limits already set under it. Watch `detail.limit` in `429` answers and
`requests` in `GET /v1/apps/{a}/metrics`: they show which bucket to raise. Self-hosted with `--workers N` (and on Cloudflare with N isolates), one caller can get up to N times `caller`, while
the per-app totals stay exact.

**Storage.** An app's SQL, KV and blob resources share 100 MiB unless the host sets their quotas
(`PUT /v1/apps/{a}/resources`). Business data outgrows that, so set a quota for each resource you expect to grow. Size
it as rows × bytes per row, doubled for indexes, plus a year of growth, and check
`GET /v1/apps/{a}/usage` monthly.

- Keep files (attachments, scans, exports) in a blob resource, not in SQL: a row is at most 2 MB, and a database
  stays faster when it holds records only.
- One SQL resource is one database whose statements run one at a time. Keep `batch()` calls short, and move long
  reports to a queue, where an event has 10 minutes instead of a request's 30 seconds.
- Each SQL call is a round trip to the database's Durable Object. A page that makes ten queries one after another pays
  ten trips, so have apps read what a request needs in one `batch()` ([Round trips](getting-started-app.md#4-bindings)).
- Data that several apps read, such as master data, can go in a shared KV or blob resource. Its quota is its own
  (100 MiB by default, `PUT /v1/shared/{type}/{name}`), and it is counted once, however many apps use it.

**People and roles.** Write each role's permissions once as a named ceiling (`PUT /v1/ceilings/{name}`) and put
`role:<name>` in assertions. A ceiling written out in full grows with every app and scope, and some 250 entries already
make a token longer than nginx accepts in one header by default ([Reverse proxy and TLS](#reverse-proxy-and-tls-self-hosted)); a token that names
roles stays under 1 KB. Changing a role then applies to live tokens within `ROOTSTOCK_AUTH_CACHE_MS`.

**Logs and audit.** Rootstock keeps logs and audit entries for operations, not as an archive:

- An app's log keeps 5000 entries for at most 7 days. A busy app reaches 5000 within minutes, so collect the JSON lines
  (stdout, or Workers Logs on Cloudflare) if you need more.
- The audit log keeps a tenant's last 100,000 entries for at most 400 days, the entries apps write included. 50,000
  business actions a day fill it in two days. Copy it regularly to your own storage: page through
  `GET /v1/audit?after=<cursor>` every few minutes and keep the last cursor.

**Work that does not fit in a request.** A request has 30 seconds to its response headers and 1000 subrequests
(binding calls, `env.RS` calls, `fetch()`). A month-end close, an import of a large file or a report over a year
of orders does not fit. Queue it in steps (an event has 10 minutes and its own subrequests), write progress to SQL,
and let the front end poll or stream.

## Incidents

| What you see | Likely cause | What to do |
|---|---|---|
| Every request fails or times out; `GET /` does not answer | self-hosted: a worker process stuck or restarting, or a watchdog gave up; Cloudflare: an outage or a bad deploy | read the watchdog's events and the service manager's log, and restart; on Cloudflare, check the latest deployment and roll it back |
| Everything answers `E_INTERNAL` after a configuration change | an invalid `ROOTSTOCK_RATE_LIMITS` | fix or remove it |
| One app gets `E_APP_SUSPENDED` | the circuit breaker | it retries by itself after the cooldown; if it keeps coming back, [above](#the-circuit-breaker) |
| SQL calls of every app time out while everything else answers | self-hosted: an unbounded query holds up the `sql` process | the watchdog restarts it and attributes the query's app (`"process":"sql"`); see the next row |
| Repeated restarts self-hosted, the same app `attributed` each time | an endless loop or unbounded query in that app | it is suspended after the second; tell its tenant; resume it after a fix |
| Many `429 E_RATE_LIMITED` | a busy app, a misbehaving client, or an attack | `detail.limit` names the bucket; raise it, or find the caller in the logs |
| All of a tenant's tokens fail (`E_UNAUTHENTICATED`) | its JWKS or `jwksUri` changed or is unreachable, or `ROOTSTOCK_URL` changed | check the registration (`getTenant`) and the audit log for `tenant.put`; see [keys](keys.md) |
| On Cloudflare, `env.RS.host()` (or egress) to a hostname on a zone of the same account fails, though the host answers from outside | a deployment from before 0.4.0, whose `fetch()` goes straight to the zone's origin and skips its Worker routes | redeploy with `rootstock deploy-cloudflare` 0.4.0 or later (`global_fetch_strictly_public`, [above](#topology)) |
| On Cloudflare, every `env.RS.host()` call answers 404 | the host is a `*.workers.dev` Worker of the same account as Rootstock, which Cloudflare refuses (error 1042) | give the host a custom domain and register it as the tenant's `hostUrl`, or reach it through a service binding (`deploy-cloudflare --service`, [above](#topology)) |
| A key leaked | — | [Key rotation and revocation](keys.md) |
| After a restore or a move, token exchange and `/.well-known/jwks.json` fail, and apps that need secrets do not load | a different KEK: Rootstock's signing keys and the secrets cannot be opened | start with the KEK the data was written with; there is no other way to open them |
| Data wrong after an upgrade | a regression in a data move | stop; restore the backup from before the upgrade with the previous version; report it with the drill's output |
| The disk is full (self-hosted) | data growth | free space or grow the volume; purge uninstalled apps' data (`admin.purgeData`) |
