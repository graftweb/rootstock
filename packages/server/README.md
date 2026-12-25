# @graftweb/rootstock-server

The Rootstock platform worker: the gateway (`src/gateway`), control plane (`src/control`), auth (`src/auth`), infrastructure services (`src/infra`) and the app runtime (`src/runtime`). One build runs on workerd and on Cloudflare; see [docs/design](../../docs/design/README.md).

## Cloudflare

`wrangler.jsonc` declares the same bindings as `src/env.ts`. Deploy from the repository root with a Workers Paid account (Worker Loader needs it):

```sh
npx wrangler login
npm run deploy:cloudflare -w packages/server -- --url https://rootstock.<subdomain>.workers.dev
```

The script builds `dist/worker.js`, creates the R2 bucket when missing, generates `ROOTSTOCK_KEK` and `ROOTSTOCK_OPERATOR_KEY` on the first deploy (saved to `.rootstock/cloudflare-<name>.secrets.json`; keep the KEK) and deploys with `ROOTSTOCK_URL` set. `--domain` attaches a custom domain, `--dry-run` validates without uploading. Admin keys for single-tenant setups: `npx wrangler secret put ROOTSTOCK_ADMIN_KEYS -c packages/server/wrangler.jsonc`.
