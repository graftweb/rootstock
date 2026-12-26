# @graftweb/rootstock-cli

The `rootstock` command: build and check `.rootstock` packages, run Rootstock locally on workerd, and deploy.

```sh
rootstock check                 # rootstock.json, the worker build, env names and scopes, migration lint
rootstock check --against active  # …and the migrations of the active deployment are unchanged
rootstock build                 # .rootstock/<id>-<version>.rootstock, prints the digest
rootstock dev                   # local Rootstock + local host; redeploys on every change
rootstock serve --port 8787     # Rootstock on workerd with a data directory
rootstock deploy --url https://rs.example.com --key $ROOTSTOCK_ADMIN_KEY
rootstock deployments | rollback [--to <id>] | promote <draft> | describe
rootstock secrets list | secrets set <NAME> [value]
rootstock grant show
rootstock logs [--follow] [--type request|event|console|exception] [--request <id>]
```

The admin commands take `--url` and `--key` (or `--tenant` and `--private-key`), or `ROOTSTOCK_URL`, `ROOTSTOCK_ADMIN_KEY`, `ROOTSTOCK_TENANT` and `ROOTSTOCK_PRIVATE_KEY`; `--app <id>` defaults to the id in `./rootstock.json`. `rootstock help` lists every option.

A project has `rootstock.json`, a worker entry (`server/index.ts` by default) and, for each SQL resource, a migrations directory of `NNNN_<name>.sql` files. See [docs/design](../../docs/design/README.md) §4–§5.

`rootstock dev` prints the local host's address. `POST /token` with `{ "app": "<appId>", "azp"?: "<source app>", "sub"?: "<user>" }` returns an access token; `/apps/<appId>/<path>` forwards a request as the default user (`--user`, or the `x-dev-user` header; an empty header means anonymous). `rootstock dev` prints the app's log as it happens: one line per request (`12:00:01.234 GET /notes 200 3ms client  #1a2b3c4d`), per event, and per `console.*` call or exception of the worker. `rootstock dev --reset` deletes the local data first, for when an applied migration was edited (`E_MIGRATION_CHANGED`).

## Watchdog

`rootstock serve` and `rootstock dev` run workerd under a watchdog. workerd enforces no CPU limit, so an app's endless loop, or an unbounded SQL query, holds up the whole process; the watchdog notices and restarts it.

- Every `--watchdog-interval` seconds (default 5) it requests `GET /` and `GET /.well-known/jwks.json` (which goes through a Durable Object). A request that takes longer than `--watchdog-timeout` seconds (default 5) or answers wrongly fails the round; after `--watchdog-failures` failed rounds in a row (default 3) workerd is stopped (SIGTERM, then SIGKILL after 2 s: a busy process ignores SIGTERM) and started again at once.
- When workerd exits on its own it is started again after 1 s, doubling up to 30 s while it keeps exiting; the delay goes back to 1 s once it has run for 60 s. After 5 starts in a row that fail, the command gives up and exits with status 1.
- `--no-watchdog` runs workerd without either.
- Requests in flight when workerd is restarted fail; data is on disk and survives. Restarting does not stop the app that caused it: an app that loops on every request will cause a restart every time, so find it in the log and remove its deployment.

Each event is one JSON line on stderr:

```json
{"time":"2026-12-25T17:07:06.345Z","source":"rootstock-watchdog","event":"probe-failed","probe":"GET /","failures":2,"error":"no answer in 5000 ms"}
{"time":"2026-12-25T17:07:06.345Z","source":"rootstock-watchdog","event":"unresponsive","pid":20181,"failures":3}
{"time":"2026-12-25T17:07:08.350Z","source":"rootstock-watchdog","event":"restarting","reason":"unresponsive","delayMs":0,"restarts":1}
{"time":"2026-12-25T17:07:08.506Z","source":"rootstock-watchdog","event":"started","pid":20225,"restarts":1}
```

Events: `started`, `probe-failed`, `unresponsive`, `exited` (`code`, `signal`), `restarting` (`reason`: `unresponsive`, `exited` or `start-failed`; `delayMs`), `start-failed`, `gave-up`, `stopped`. In production, run `rootstock serve` itself under a service manager (systemd, a container restart policy) so a crash of the command is covered too.

