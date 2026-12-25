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
});
```

- `ctx.principal`: who is calling, as the gateway established it; `scopes` is already the effective set (`"*"` = all).
- `env.RS`: `app(id).fetch()`, `host().fetch()`, `asUser(id)`, `tenantId`, `appId`, `deployment`, `resources`.
- `request.url` is the app's own path (`/notes`), without the gateway's `/<tenant>/<appId>` prefix.
- `requireScope(ctx, ...scopes)`, `requireUser(ctx)`, `hasScope(principal, scope)`, `principalOf(request)`.

The platform puts `ctx.principal` on every handler and maps platform events to `scheduled()` and `queue()` even without this package; `defineWorker` adds the types and the error mapping.
