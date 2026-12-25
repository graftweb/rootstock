# Conformance

Checks that the platform worker behaves the same on workerd and on Cloudflare.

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

`?only=loader,props` restricts the run to the named checks.
