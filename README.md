# Rootstock

A lightweight, composable backend framework for self-improving web applications: each mini app's backend runs as a lightweight worker, published at runtime by the host app, with identity and authorization decided by the host and enforced by Rootstock. The server-side half of [Graft](https://github.com/graftweb/graft); the two integrate but do not depend on each other.

Status: in development. 0.1.0 is on npm; `main`, and the guides, are ahead of it (`rootstock types`, the router, `@graftweb/rootstock/testing`, canaries and more arrive with the next release). Guide: [docs/guide](docs/guide/README.md). Design (Chinese): [docs/design](docs/design/README.md), with an [English translation](docs/design/en/README.md). Feasibility study (Chinese): [docs/feasibility](docs/feasibility/README.md). API reference: `npm run docs:api` builds it into `dist/api`; every release publishes it on GitHub Pages.

| Package | |
|---|---|
| [`@graftweb/rootstock`](packages/worker) | The worker SDK for app backends: `defineWorker`, `ctx.principal`, scope checks, binding types |
| [`@graftweb/rootstock-host`](packages/host) | For host backends: signing keys, user assertions, token exchange, the admin and operator APIs, verifying calls from apps |
| [`@graftweb/rootstock-graft`](packages/graft) | Graft integration: `rootstockProxy` on the host, `backend(app).fetch` in apps |
| [`@graftweb/rootstock-cli`](packages/cli) | The `rootstock` command: `check`, `build`, `dev`, `serve`, `deploy` |
| [`@graftweb/rootstock-server`](packages/server) | The platform worker: gateway, control plane, auth and infrastructure services, for workerd and Cloudflare |
| [`@graftweb/rootstock-protocol`](packages/protocol) | Manifest, principal, grant, token and binding types; the manifest's JSON Schema; error codes |
| [`packages/conformance`](packages/conformance) | Not published: the same conformance suite on workerd and on Cloudflare, and a platform probe |

## Quick start

Run the example Mini App (a notes app with a SQL database) on a local Rootstock:

```sh
npm install && npm run build
cd examples && npm install
npx rootstock dev notes        # Rootstock on workerd at :8787, a local host at :8788; redeploys on change
curl -X POST localhost:8788/apps/com.example.notes/notes -H 'content-type: application/json' -d '{"text":"hi"}'
curl localhost:8788/apps/com.example.notes/notes
```

`node server.mjs` in `examples/` adds a Graft host page at http://localhost:8790/host/; see [examples](examples/README.md). Then read [Getting started: app](docs/guide/getting-started-app.md) to write a backend, and [Getting started: host](docs/guide/getting-started-host.md) to connect your host.

## Development

```sh
npm install
npm run build
npm run typecheck
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md); releases: [docs/contributing/release.md](docs/contributing/release.md).

## License

[Apache License 2.0](LICENSE)
