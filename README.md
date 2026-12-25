# Rootstock

A lightweight, composable backend framework for self-improving web applications: each mini app's backend runs as a lightweight worker, published at runtime by the host app, with identity and authorization decided by the host and enforced by Rootstock. The server-side half of [Graft](https://github.com/graftweb/graft); the two integrate but do not depend on each other.

Status: in development. Design: [docs/design](docs/design/README.md). Feasibility study (Chinese): [docs/feasibility](docs/feasibility/README.md).

| Package | |
|---|---|
| [`@graftweb/rootstock-protocol`](packages/protocol) | Manifest, principal, grant, token and binding types; error codes |

## Development

```sh
npm install
npm run build
npm run typecheck
npm test
```

## License

[Apache License 2.0](LICENSE)
