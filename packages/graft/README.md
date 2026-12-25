# @graftweb/rootstock-graft

Graft integration for Rootstock. The host proxies an app's requests to its backend and vouches for which app is calling; the app never holds a credential and needs no `connect-src` for the gateway.

Host:

```ts
import { rootstockProxy } from "@graftweb/rootstock-graft/host";

rootstockProxy(host, {
  gateway: "https://rs.example.com/acme",
  // The host backend checks its session, signs a user assertion with azp and target, and exchanges it at /v1/token.
  // scope comes from the app: the backend may only narrow the token with it, never use it as the user's ceiling.
  getToken: ({ azp, target, scope }) =>
    fetch("/api/rootstock-token", { method: "POST", body: JSON.stringify({ azp, target, scope }) }).then((r) => r.json()),
  // Part of the token cache key; without it, call proxy.clear() when the session changes.
  user: () => session.userId,
});
```

App:

```ts
import { backend } from "@graftweb/rootstock-graft/app";

const res = await backend(app).fetch("/notes", { method: "POST", body: JSON.stringify({ text }) });
```

`describeForAI(host, { forApp, describe })` adds the backends' scopes and API to `host.describeForAI()`. See [docs/design](../../docs/design/README.md) §6.
