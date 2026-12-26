# Rootstock guide

Rootstock runs the backends of Mini Apps. A host application — the **host** — publishes each app's server code to Rootstock, where it runs as a lightweight worker with SQL, blob, key-value, queue, cron and secret bindings. Rootstock has no accounts of its own: the host backend proves who the user is, and records what it decided each app may do. It runs self-hosted on one `workerd` process, or on Cloudflare, with the same build.

Rootstock and [Graft](https://github.com/graftweb/graft) work together without depending on each other. With Graft, the host proxies an app's requests to its backend and vouches for which app is calling; the app holds no credential. Without Graft, any front end can call a backend with a token the host backend gives it.

| Read | When you want to |
|---|---|
| [Getting started: host](getting-started-host.md) | connect your host backend: register, sign assertions, publish packages, record decisions |
| [Getting started: app](getting-started-app.md) | write a Mini App backend: `rootstock.json`, the worker, bindings, migrations, local development |
| [Identity and authorization](auth.md) | know who a request comes from, what it may do, and how apps call each other |
| [App origins](app-origins.md) | serve each app on a host name of its own, with its own pages and cookies (optional) |
| [Security model](security.md) | know the trust boundaries, what isolates tenants and apps, and the known limits |
| [Key rotation and revocation](keys.md) | replace a key routinely, or stop what a leaked one allowed |
| [Error codes](errors.md) | look up an error code: what raises it, what to do |
| [Upgrading](upgrading.md) | move a deployment to a newer version: what moves, what behaves differently |
| [Operations](operations.md) | run a deployment in production: topology, proxy and TLS, keys, backups, monitoring, the circuit breaker, upgrades, limits, incidents |
| [Compatibility](compatibility.md) | know what stays compatible across releases, what is breaking, and how deprecation works |

## The pieces

| Term | What |
|---|---|
| Host | Your application. Its backend is the administrator of its tenant: it publishes packages, decides grants and proves users' identities. |
| Tenant | One host on a Rootstock deployment: its issuer and keys, its apps, their data. Tenants never see each other. |
| App | A Mini App: the same id as its `graft.json`. Its backend is a package with a `rootstock.json`, a worker module and migrations. |
| Gateway | Rootstock's only public endpoint: `<gateway>/<tenant>/<appId>/<path>` reaches an app; `<gateway>/v1/…` is the admin API. |
| Principal | Who a request is from, as the gateway established it: `host`, `app`, `user-delegated`, `client` or `anonymous`, with the effective scopes. A worker never sees a credential. |
| Scope | Something an app's backend offers (`notes.read`), declared in its `rootstock.json`. |
| Grant | What the host decided an app may do: its own permissions, and the most it may do for a user. |
| Consent | What a user agreed an app may do for them, needed when the app acts while the user is away. |
| Deployment | One package version, active for an app. There is one active backend per app; a new deployment replaces it. |

## Packages

| Package | What |
|---|---|
| `@graftweb/rootstock` | the worker SDK for app backends: `defineWorker`, `ctx.principal`, `env.RS` |
| `@graftweb/rootstock-host` | for host backends: keys, user assertions, token exchange, the admin and operator APIs, verifying calls from apps |
| `@graftweb/rootstock-graft` | Graft integration: `rootstockProxy` on the host, `backend(app).fetch` in apps |
| `@graftweb/rootstock-cli` | the `rootstock` command: `check`, `build`, `dev`, `serve`, `deploy` |
| `@graftweb/rootstock-server` | the platform: gateway, control plane, auth and infrastructure, for workerd and Cloudflare |
| `@graftweb/rootstock-protocol` | shared types, the manifest schema, error codes |

These pages follow the repository's `main`; a feature added since the last release on npm needs the next one (see [docs/release-notes](../release-notes)). The design behind all this is in [docs/design](../design/README.md) (in Chinese, with an [English translation](../design/en/README.md)), and the feasibility study in [docs/feasibility](../feasibility/README.md).
