# Conformance

Checks that the platform worker behaves the same on workerd and on Cloudflare. See [docs/design](../../docs/design/README.md) §8.

## Suite

The same fixtures (`fixtures/`) and assertions (`suite/`) against either target. Each run registers a fresh tenant through the operator API.

```sh
npm run build                                  # the server bundle and the packages the suite imports
npm run conformance -w packages/conformance    # a fresh workerd process with a temporary data directory

# a deployed gateway (Cloudflare)
CONFORMANCE_URL=https://rootstock.<subdomain>.workers.dev \
CONFORMANCE_OPERATOR_KEY=<ROOTSTOCK_OPERATOR_KEY> \
npm run conformance -w packages/conformance
```

`CONFORMANCE_TOPOLOGY=split` runs the local target as `rootstock serve` does by default, split into a control, an SQL and two worker processes, behind a round-robin proxy (the check that one caller is limited before the app needs a single isolate and is skipped). `CONFORMANCE_SLOW=1` adds the cron check (it waits for the next minute); `CONFORMANCE_TENANT_LOG=<file>` appends the id of every tenant a run registers, for cleaning up after a run that did not finish; `CONFORMANCE_VERBOSE=1` shows workerd's output. Node's `fetch` ignores proxy variables: behind a proxy, run remote targets with `NODE_USE_ENV_PROXY=1` and `https_proxy` set.

### Cloudflare staging

`.github/workflows/cloudflare-conformance.yml` runs nightly and by hand: it deploys the current commit as the `rootstock-staging` worker (its own Durable Objects and R2 bucket `rootstock-staging-blobs`) with the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, sets a fresh operator key, runs the suite with `CONFORMANCE_SLOW=1` and deletes the tenants it registered, also when the run fails. The URL is `https://rootstock-staging.<account subdomain>.workers.dev` unless the repository variable `ROOTSTOCK_STAGING_URL` says otherwise. The deploy is `scripts/staging/deploy.sh`, which `.github/workflows/online-e2e.yml` shares (same concurrency group, so the two never overlap).

The staging worker owns the route of its app origins: every deploy sets `*.rootstock.top/*` and `ROOTSTOCK_APP_ORIGIN=https://{key}.rootstock.top` (the repository variables `ROOTSTOCK_STAGING_APP_ORIGIN` and `ROOTSTOCK_STAGING_APP_ZONE` change the template and the zone). Nothing else may serve that domain. The token needs Workers Scripts and R2 edit permissions on the account, and Zone read and Workers Routes edit on the zone; the zone needs a proxied wildcard DNS record `*`. The script stops with an error that names what is missing. Deleting a tenant does not delete its blobs yet, so the staging bucket has a lifecycle rule that expires every object after a day (set once: `npx wrangler r2 bucket lifecycle add rootstock-staging-blobs expire-all --expire-days 1`).

## Upgrade drill

`upgrade/run.ts` upgrades real data: it installs a released version from npm (`UPGRADE_FROM`, default `0.1.0`), runs its `rootstock serve` on a fresh data directory and seeds a tenant and two apps (`upgrade/fixtures`) through that version's own host client and CLI: SQL rows, KV keys (`UPGRADE_KEYS`, default 1200) and a chunked value, blobs, a shared KV namespace read by the second app, a queue with delivered messages, dead letters and delayed messages, a secret and a cron schedule. It keeps an access token and a static admin key from before. Then it starts this checkout's `rootstock serve` on the same data directory: first killed (SIGKILL) as soon as the SQLite files show the move to the new layout under way and at two later points, then started for good. It checks that everything reads back the same, that nothing is left in the old layout, that delayed messages arrive once and dead letters replay, that the old token still works and the static key opens `/v1` only, that new writes and a new version with a migration deploy, and that another restart changes nothing.

```sh
npm run build
npm run upgrade -w packages/conformance                    # prints a Markdown report; exit 1 on a failed check
UPGRADE_SLOW=1 npm run upgrade -w packages/conformance     # also waits for a cron tick after the upgrade
npm run upgrade -w packages/conformance -- --json out.json
```

The data directory and both servers' logs are kept when a check fails (`UPGRADE_KEEP=1`: always). `UPGRADE_KILL_AFTER` sets the kill points (default `moving,600,2500`: when the move has started, then after 600 and 2500 ms).

On Cloudflare, `.github/workflows/upgrade-drill.yml` (run by hand, input `from`) deploys the release's tag as the worker `rootstock-upgrade-drill` with its own bucket, runs `--phase seed`, deploys the current commit to the same worker, runs `--phase verify`, and deletes the worker and the bucket's contents. The phases take `UPGRADE_URL`, `UPGRADE_OPERATOR_KEY` and optionally `UPGRADE_TENANT` and `UPGRADE_ADMIN_KEY`; `--state <file>` carries what the seed wrote, including the tenant's private key, to the verify phase.

## Benchmark

`bench/run.ts` deploys `fixtures/bench` and times, from the client over HTTP: the first request of a new deployment (cold load), a hot request, a SQL read and write, KV put and get, 1 MiB blob put and get, and one app-to-app hop. It prints a Markdown table with the machine; `--json <file>` also writes the numbers. Requests are sequential and paced under the gateway's per-app rate limit.

```sh
npm run build
npm run bench -w packages/conformance                   # a fresh workerd process
npm run bench -w packages/conformance -- --json out.json
BENCH_N=50 BENCH_COLD=2 npm run bench -w packages/conformance   # fewer samples
```

With `CONFORMANCE_URL` and `CONFORMANCE_OPERATOR_KEY` set it runs against that gateway instead. Results for one machine are in docs/design §9.

## Platform probe

`probe/` is a standalone worker that exercises every runtime capability the server relies on (Worker Loader, `ctx.exports` with props, `globalOutbound`, loader limits, SQLite Durable Objects and alarms, R2, concurrent dynamic workers) and reports each as a JSON check.

```sh
# workerd (local)
npm run probe:dev -w packages/conformance
curl http://localhost:8787/probe

# Cloudflare (Workers Paid plan)
npx wrangler r2 bucket create rootstock-probe
npm run probe:deploy -w packages/conformance
curl https://rootstock-probe.<subdomain>.workers.dev/probe
curl https://rootstock-probe.<subdomain>.workers.dev/probe/alarm; sleep 3
curl https://rootstock-probe.<subdomain>.workers.dev/probe/alarm/check
```

`?only=loader,props` restricts the run to the named checks. `probe/wrangler.cpu.jsonc` deploys the same probe with a CPU limit on the loader worker itself, to see whether it bounds the dynamic workers.
