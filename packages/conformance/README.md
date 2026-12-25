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

`CONFORMANCE_SLOW=1` adds the cron check (it waits for the next minute); `CONFORMANCE_VERBOSE=1` shows workerd's output. Node's `fetch` ignores proxy variables: behind a proxy, run remote targets with `NODE_USE_ENV_PROXY=1` and `https_proxy` set.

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
