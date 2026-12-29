# @graftweb/rootstock-cli

The `rootstock` command: build and check `.rootstock` packages, run Rootstock locally on workerd, and deploy.

```sh
rootstock check                 # rootstock.json, the worker build, env names and scopes, migration lint
rootstock check --against active  # …and the migrations of the active deployment are unchanged
rootstock build                 # .rootstock/<id>-<version>.rootstock, prints the digest
rootstock build --source        # …with the app's source under source/, named in provenance
rootstock types                 # rootstock-env.d.ts: the worker's Env from rootstock.json
rootstock types --host-api gateway  # …and rootstock-host.d.ts: HostClient, env.RS.host() typed from the host's OpenAPI
rootstock dev                   # local Rootstock + local host; redeploys on every change
rootstock serve --port 8787     # Rootstock on workerd with a data directory (control, sql and worker processes)
rootstock deploy --url https://rs.example.com --key $ROOTSTOCK_ADMIN_KEY
rootstock deploy-cloudflare --url https://rs.example.workers.dev   # Rootstock itself on Cloudflare (needs wrangler)
rootstock deploy --canary 10    # serve 10% of the requests from the new deployment first
rootstock deployments | rollback [--to <id>] | promote <draft> | canary promote|abort | describe
rootstock secrets list | secrets set <NAME> [value]
rootstock grant show
rootstock shared list | show <kv|blob> <name> | quota <kv|blob> <name> <size|default> | delete <kv|blob> <name> [--force]
rootstock logs [--follow] [--type request|event|console|exception|alert] [--request <id>]
rootstock metrics [--since 24h] [--step 1h]
```

The admin commands take `--url` and `--key` (or `--tenant` and `--private-key`), or `ROOTSTOCK_URL`, `ROOTSTOCK_ADMIN_KEY`, `ROOTSTOCK_TENANT` and `ROOTSTOCK_PRIVATE_KEY`; `--app <id>` defaults to the id in `./rootstock.json` (`shared` is the tenant's, without `--app`). `rootstock help` lists every option.

A project has `rootstock.json`, a worker entry (`server/index.ts` by default) and, for each SQL resource, a migrations directory of `NNNN_<name>.sql` files. See [docs/design](../../docs/design/README.md) §4–§5.

`rootstock dev` prints the local host's address. `POST /token` with `{ "app": "<appId>", "azp"?: "<source app>", "sub"?: "<user>" }` returns an access token; `/apps/<appId>/<path>` forwards a request as the default user (`--user`, or the `x-dev-user` header; an empty header means anonymous). `rootstock dev` prints the app's log as it happens: one line per request (`12:00:01.234 GET /notes 200 3ms client  #1a2b3c4d`), per event, and per `console.*` call or exception of the worker. `rootstock dev --reset` deletes the local data first, for when an applied migration was edited (`E_MIGRATION_CHANGED`). `--app-origin "http://{key}.localhost:8787"` (`serve` and `dev`, or `ROOTSTOCK_APP_ORIGIN`) also serves each app on its own origin; see [App origins](../../docs/guide/app-origins.md).

## Vite

With Graft's Vite plugin, one `vite build` gives both packages, side by side next to `dist/`:

```ts
// vite.config.ts
import graft from "@graftweb/vite-plugin";
import rootstock from "@graftweb/rootstock-cli/vite";

export default { plugins: [graft(), rootstock()] };
```

`rootstock({ dir, entry, out, minify, sourcemap })`: `dir` is where `rootstock.json` is (default: the Vite root), `out` a path relative to the root or `false`. It warns when `graft.json` and `rootstock.json` have different ids or versions, and a backend that does not build fails the build. During development, run `vite` and `rootstock dev` side by side.

`rootstock export --app <id> [--out file]` downloads an app's data as a ZIP; `rootstock import <file> --app <id>` replaces the data of an app that is not installed with it (another app, or the same one after an uninstall), after which you deploy it. Both take the admin options of `deploy`.

`rootstock backup --data <dir> --out <new dir>` copies a data directory consistently, also while `serve` runs (Node ≥ 22.13 for `node:sqlite`); restore by starting `serve` on the copy. `serve --backup-dir <dir>` backs up every `--backup-every` hours (default 24) into `<dir>/<time>` and keeps the newest `--backup-keep` (default 7); each run logs a JSON line with `source: "rootstock-backup"` on stderr. A backup contains the data directory's keys (the KEK opens every secret): protect it accordingly.

`serve` and `dev` keep an uninstalled app's data for `--retention-days` (or `ROOTSTOCK_RETENTION_DAYS`; default 30, `0` until it is deleted through `DELETE /v1/apps/<id>/data`), then purge it.

## Processes

workerd enforces no CPU limit, so an app's endless loop, or an unbounded SQL query, holds up the process it runs in. `rootstock serve` therefore splits the platform into processes that share one data directory:

| Process | What it runs | Listens on |
|---|---|---|
| `control` | the registry, auth, KV and blob metadata, app state, queues, logs and rate limits (Durable Objects) | Unix sockets in `<data>/run/` |
| `sql` | every app's SQL databases | Unix sockets in `<data>/run/` |
| `worker-0` … | the gateway and the apps' workers, no Durable Objects | `--port` … `--port` + N − 1 (`--workers N`, default 1) |

An endless loop holds up one worker process; with `--workers 2` or more behind a reverse proxy that spreads requests over the ports, the others go on serving. An unbounded query holds up the `sql` process: every app's SQL waits until the watchdog restarts it, everything else goes on. The processes reach each other over Unix sockets in `<data>/run/` (owner only; under `/tmp/rootstock-<hash>` when that path is too long for a socket). Circuit breakers and the global rate limits live in the `control` process, so they hold across worker processes; each worker process counts a caller's own share of an app's rate limit separately (at most N times the share), and caches active deployments, grants, a tenant's auth state and KV reads for up to 1 s, 5 s, `ROOTSTOCK_AUTH_CACHE_MS` and 2 s, as on Cloudflare: a change made through one worker process reaches the others within those times.

`--single-process` runs everything in one workerd process, as before. `rootstock dev` runs one process unless given `--split` (or `--workers`). Both layouts use the same data directory, so a server can switch between them.

## Watchdog

`rootstock serve` and `rootstock dev` run each workerd process under a watchdog of its own, which restarts it when it stops answering: only the process that is stuck.

- Every `--watchdog-interval` seconds (default 5) it probes the process: `GET /` on a worker process; `GET /health` on the health socket of the `control` and `sql` processes (a read of each kind of object they hold); `GET /` and `GET /.well-known/jwks.json` (which goes through a Durable Object) with `--single-process`. A probe that takes longer than `--watchdog-timeout` seconds (default 5) or answers wrongly fails the round; after `--watchdog-failures` failed rounds in a row (default 3) the process is stopped (SIGTERM, then SIGKILL after 2 s: a busy process ignores SIGTERM) and started again at once.
- When workerd exits on its own it is started again after 1 s, doubling up to 30 s while it keeps exiting; the delay goes back to 1 s once it has run for 60 s. After 5 starts in a row that fail, the command gives up, stops the other processes and exits with status 1.
- `--no-watchdog` runs workerd without either.
- Requests in flight in a process that is restarted fail; data is on disk and survives. Requests waiting on a restarted `sql` process fail too.
- workerd does not outlive the command: its processes are killed when the command exits, and, when the command itself is killed (SIGKILL), by a small reaper process the command starts, which holds a pipe from it.
- **Attribution.** Under the watchdog the platform logs a line on workerd's stdout when an app invocation (a request, an App → App call, a scheduled or queue event) starts and when it ends; the watchdog reads them and passes every other stdout line on. A busy loop or an endless query stops the process before the end line of the invocation that caused it, and nothing can start after it, so when workerd stops answering or crashes (any signal but SIGTERM, SIGINT and SIGHUP, or a non-zero exit) the watchdog blames the most recently started invocation that never ended. The `control` and `sql` processes log such lines for each call to an object that belongs to an app (its SQL database, queue, state or log), so a query that never ends is blamed on its app too (`kind` is the call, such as `sql.query`, and there is no `deployment`: the active one counts). Once the new process answers the watchdog reports the restart to the platform as a strike against that app (`POST /v1/tenants/{t}/apps/{a}/strikes` with the operator key, through the first worker process that answers).
- **Circuit breaker.** An app blamed for 2 restarts within an hour is suspended: its requests, App → App calls and events get 503 `E_APP_SUSPENDED` and no longer reach its worker, so it cannot hold up the process again. Deploying it again (or rolling it back) clears the record; so does `DELETE /v1/apps/{id}/suspension` (`deleteSuspension()` of the admin client) without a deployment. The same breaker suspends an app after 10 wall-clock timeouts or limit errors within 5 minutes, on Cloudflare too. `ROOTSTOCK_BREAKER` (JSON with any of `strikes`, `windowSeconds`, `restarts`, `restartWindowSeconds`; 0 turns a group off) changes the policy.

Each event is one JSON line on stderr, with `process` naming the process (`control`, `sql`, `worker-0`, …) unless it runs as one:

```json
{"time":"2026-12-25T17:07:06.345Z","source":"rootstock-watchdog","event":"probe-failed","probe":"GET /","failures":2,"error":"no answer in 5000 ms","process":"worker-0"}
{"time":"2026-12-25T17:07:06.345Z","source":"rootstock-watchdog","event":"unresponsive","pid":20181,"failures":3,"process":"worker-0"}
{"time":"2026-12-25T17:07:08.350Z","source":"rootstock-watchdog","event":"restarting","reason":"unresponsive","delayMs":0,"restarts":1,"process":"worker-0"}
{"time":"2026-12-25T17:07:08.506Z","source":"rootstock-watchdog","event":"started","pid":20225,"restarts":1,"process":"worker-0"}
{"time":"2026-12-25T17:07:08.507Z","source":"rootstock-watchdog","event":"attributed","pid":20181,"tenantId":"t1","appId":"com.acme.spin","deployment":"d0mj3k2x1ab12cd34","requestId":"6f0c…","kind":"request","runningMs":15012,"inflight":1,"process":"worker-0"}
```

Events: `started`, `probe-failed`, `unresponsive`, `exited` (`code`, `signal`), `restarting` (`reason`: `unresponsive`, `exited` or `start-failed`; `delayMs`), `start-failed`, `gave-up`, `stopped`, `attributed` (the app blamed for a restart; `runningMs` since its invocation started, `inflight` how many invocations had not ended), `suspended` (the breaker took that app offline; `restarts` counted), `strike-failed` (the platform could not be told). In production, run `rootstock serve` itself under a service manager (systemd, a container restart policy) so a crash of the command is covered too.

