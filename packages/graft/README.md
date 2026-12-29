# @graftweb/rootstock-graft

Graft integration for Rootstock. The host proxies an app's requests to its backend and vouches for which app is calling; the app never holds a credential and needs no `connect-src` for the gateway.

Host:

```ts
import { rootstockProxy } from "@graftweb/rootstock-graft/host";

const proxy = rootstockProxy(host, {
  gateway: "https://rs.example.com/acme",
  // The host backend checks its session, signs a user assertion with azp and target, and exchanges it at /v1/token.
  // scope comes from the app: the backend may only narrow the token with it, never use it as the user's ceiling.
  getToken: ({ azp, target, scope }) =>
    fetch("/api/rootstock-token", { method: "POST", body: JSON.stringify({ azp, target, scope }) }).then((r) => r.json()),
  // Part of the token cache key; without it, call proxy.clear() when the session changes.
  user: () => session.userId,
  // A 403 (a permission not granted, beyond the user's ceiling, or without consent): ask, then retry once.
  onDenied: async ({ azp, target, error }) => (error?.code === "E_CONSENT_REQUIRED" && (await askConsent(azp, target, error.detail)) ? "retry" : "pass"),
});

// What the host signs for a user changed (a consent withdrawn, a new role): drop their cached tokens.
proxy.invalidate({ user: session.userId });
```

App:

```ts
import { backend } from "@graftweb/rootstock-graft/app";

const res = await backend(app).fetch("/notes", { method: "POST", body: JSON.stringify({ text }) });
```

An app without a build step ships `dist/app.bundle.js` (`@graftweb/rootstock-graft/app.bundle.js`): the app side in one self-contained ES module, to copy into the package and import by path. Request and response bodies may be streams; Graft carries them between frames as PortStreams, in every browser.

Install:

```ts
import { describeInstall } from "@graftweb/rootstock-graft/host";

const d = describeInstall({
  graft: manifest,                                        // graft.json, or Graft's resolved manifest
  rootstock: await admin.getAuthRequests(manifest.id),       // absent when the app has no backend
  graftGrant: previous?.grant,                            // to mark what is new
  backends: [await admin.describe("com.example.contacts")], // scope descriptions of other backends it asks for
});
// d.items: one list, front end and backend, each { source, kind, label, detail?, granted? }
// d.warnings: a front end that calls a backend it does not have, ids that differ, …
// d.markdown: the same for an install dialog
```

It only describes: the host still decides the Graft grant (the registry's `decide`) and the Rootstock grant (`admin.putGrant`).

`describeForAI(host, { forApp, describe, host? })` adds the backends' scopes and API to `host.describeForAI()`, and with `host` the host's own API (`admin.getHostScopes()` and `admin.getHostApi()`) as apps' backends call it with `env.RS.host()`. See [docs/design](../../docs/design/README.md) §6.
