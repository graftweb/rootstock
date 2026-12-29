# @graftweb/rootstock-server

The Rootstock platform worker: the gateway (`src/gateway`), control plane (`src/control`), auth (`src/auth`), infrastructure services (`src/infra`) and the app runtime (`src/runtime`). One build runs on workerd and on Cloudflare; see [docs/design](../../docs/design/README.md).

## Cloudflare

`wrangler.jsonc` declares the same bindings as `src/env.ts`; the package ships it with `dist/worker.js`. Deploy with a Workers Paid account (Worker Loader needs it), from a project that has the packages installed:

```sh
npm install -D @graftweb/rootstock-cli @graftweb/rootstock-server wrangler
npx wrangler login
npx rootstock deploy-cloudflare --url https://rootstock.<subdomain>.workers.dev
```

From a checkout of this repository, `npm run deploy:cloudflare -w packages/server -- --url …` builds first and does the same, with the version message `rootstock <git describe>` and the secrets file in the repository's `.rootstock/`.

The command uses the installed `dist/worker.js`, creates the R2 bucket when missing, generates `ROOTSTOCK_KEK` and `ROOTSTOCK_OPERATOR_KEY` on the first deploy (saved to `.rootstock/cloudflare-<name>.secrets.json`; keep the KEK) and deploys with `ROOTSTOCK_URL` set. The worker runs with `global_fetch_strictly_public`: its `fetch()` to a host, a JWKS, a webhook or an app's egress goes out as from the Internet, through a same-zone hostname's Worker routes ([Operations](../../docs/guide/operations.md#topology)). `--domain` attaches a custom domain (Rootstock's own; a host that is a Worker of the same account also needs one as its `hostUrl`, since Cloudflare refuses a Worker's `fetch()` to another `*.workers.dev` Worker of the account, unless it is reached through `--service <origin>=<worker>`, a service binding: [Operations](../../docs/guide/operations.md#topology)), `--dry-run` validates without uploading; every deploy is validated with `wrangler deploy --dry-run` first and prints the live version and the one it uploads (version message `rootstock-server <version>`). `--name` and `--bucket` deploy a second worker with its own R2 bucket, for example a staging one; never share a bucket between deployments. With `ROOTSTOCK_OPERATOR_KEY` in the environment, that value replaces the worker's operator key. `ROOTSTOCK_URL` is the token issuer: changing `--url` later invalidates every token issued so far. `--app-origin "https://{key}.<domain>"` also serves each app on its own origin, with a route for the wildcard; see [App origins](../../docs/guide/app-origins.md). Upgrades: Durable Object classes are only added, never renamed in place (a rename is a new migration with `renamed_classes`); see [docs/design](../../docs/design/README.md) §1. Admin keys for single-tenant setups: `npx wrangler secret put ROOTSTOCK_ADMIN_KEYS -c packages/server/wrangler.jsonc`.
