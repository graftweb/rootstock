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

`CONFORMANCE_SLOW=1` adds the cron check (it waits for the next minute); `CONFORMANCE_TENANT_LOG=<file>` appends the id of every tenant a run registers, for cleaning up after a run that did not finish; `CONFORMANCE_VERBOSE=1` shows workerd's output. Node's `fetch` ignores proxy variables: behind a proxy, run remote targets with `NODE_USE_ENV_PROXY=1` and `https_proxy` set.

### Cloudflare staging

`.github/workflows/cloudflare-conformance.yml` runs nightly and by hand: it deploys the current commit as the `rootstock-staging` worker (its own Durable Objects and R2 bucket `rootstock-staging-blobs`) with the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, sets a fresh operator key, runs the suite with `CONFORMANCE_SLOW=1` and deletes the tenants it registered, also when the run fails. The URL is `https://rootstock-staging.<account subdomain>.workers.dev` unless the repository variable `ROOTSTOCK_STAGING_URL` says otherwise. The token needs Workers Scripts and R2 edit permissions. Deleting a tenant does not delete its blobs yet, so the staging bucket has a lifecycle rule that expires every object after a day (set once: `npx wrangler r2 bucket lifecycle add rootstock-staging-blobs expire-all --expire-days 1`).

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
