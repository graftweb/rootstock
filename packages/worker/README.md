# @graftweb/rootstock

The Worker SDK for Rootstock app backends.

```ts
import { defineWorker, requireScope } from "@graftweb/rootstock";
import type { SqlDatabase } from "@graftweb/rootstock";

export default defineWorker<{ DB: SqlDatabase }>({
  async fetch(request, env, ctx) {
    requireScope(ctx, "notes.read"); // E_FORBIDDEN as a JSON error response otherwise
    const { results } = await env.DB.prepare("SELECT * FROM notes WHERE user_id = ?").bind(ctx.principal.userId ?? "").all();
    return Response.json(results);
  },
  async scheduled(event, env, ctx) {}, // ctx.principal.kind === "app"
  async queue(batch, env, ctx) {},
  async health(event, env, ctx) {}, // before a new deployment takes traffic; throw to keep the active one
  async purgeUser(event, env, ctx) {
    // The host asked to remove a user's data (POST /v1/users/{userId}/purge).
    await env.DB.prepare("DELETE FROM notes WHERE user_id = ?").bind(event.userId).run();
  },
});
```

- `ctx.principal`: who is calling, as the gateway established it; `scopes` is already the effective set (`"*"` = all).
- `env.RS`: `app(id).fetch()`, `host().fetch()`, `asUser(id)`, `audit({ action, target?, detail? })` (an entry in the tenant's audit log, as the app), `tenantId`, `appId`, `deployment`, `resources`.
- `request.url` is the app's own path (`/notes`), without the gateway's `/<tenant>/<appId>` prefix.
- `requireScope(ctx, ...scopes)`, `requireUser(ctx)`, `hasScope(principal, scope)`, `principalOf(request)`.

## Router

```ts
import { defineWorker, router } from "@graftweb/rootstock";
import type { Env } from "../rootstock-env"; // rootstock types

const api = router<Env>()
  .get("/notes/:id", "notes.read", (request, env, ctx) => Response.json({ id: ctx.params.id }))
  .post("/notes", { scope: ["notes.write"], user: true }, async (request, env, ctx) => new Response(null, { status: 201 }));

export default defineWorker<Env>({ fetch: api.fetch });
```

Patterns are `/a/:param` and `/a/*` (`ctx.params["*"]`). Routes are checked in order. A route's scopes and `user` are checked before its handler runs. An unknown path answers 404 `E_NOT_FOUND`, and another method on a known path answers 405 with `Allow`.

## Testing

`@graftweb/rootstock/testing` (Node.js 22.13 or later) runs a worker on in-memory bindings built from `rootstock.json`, with its migrations applied:

```ts
const t = await createTestEnv<Env>({ dir: ".", secrets: { MAIL_KEY: "x" } });
const res = await t.fetch(worker, "/notes", { principal: { userId: "alice", scopes: ["notes.read"] } });
await t.deliver(worker, "JOBS"); // the queue handler, on what was sent
await t.scheduled(worker, "digest");
t.close();
```

See [Getting started: app](../../docs/guide/getting-started-app.md#unit-tests).

The platform puts `ctx.principal` on every handler and maps platform events to `scheduled()`, `queue()`, `health()` and `purgeUser()` even without this package; `defineWorker` adds the types and the error mapping. A worker without `purgeUser()` reports that it does not support user purges; returning from it confirms the purge, throwing reports a failure.
