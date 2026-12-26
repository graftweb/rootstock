# Getting started: app

A Mini App's backend is a worker module, a `rootstock.json` and, for SQL, migrations. It sits next to the app's front end; the two share the app id. This page writes a small notes backend, runs it locally and calls it from the front end.

## 1. Files

```text
notes/
  graft.json            the front end's manifest (Graft), id "com.example.notes"
  index.html
  rootstock.json        the backend's manifest, the same id
  server/index.ts       the worker
  migrations/0001_init.sql
```

```sh
npm install @graftweb/rootstock
npm install -D @graftweb/rootstock-cli
```

## 2. rootstock.json

A manifest **asks**; the host **decides**. Resources, scopes for other apps, offline use, public paths and network access are all requests the host grants or not.

```json
{
  "$schema": "https://cdn.jsdelivr.net/npm/@graftweb/rootstock-protocol@0/schema/rootstock.v1.json",
  "rootstock": 1,
  "id": "com.example.notes",
  "version": "0.1.0",
  "compatibilityDate": "2026-12-01",
  "resources": {
    "DB": { "type": "sql", "migrations": "migrations/" },
    "FILES": { "type": "blob", "quota": "1GB" },
    "JOBS": { "type": "queue", "maxRetries": 5, "deadLetter": true }
  },
  "schedules": [{ "name": "digest", "cron": "0 7 * * *", "timezone": "Europe/Paris" }],
  "secrets": [{ "name": "MAIL_KEY", "required": true, "reason": "sends the daily digest" }],
  "vars": { "MAX_NOTES": "1000" },
  "egress": ["https://api.mail.example"],
  "auth": {
    "scopes": {
      "notes.read": { "description": "Read your notes", "principals": ["user"] },
      "notes.write": { "description": "Add and delete your notes", "principals": ["user"] }
    },
    "requests": { "delegate": ["host:profile.read"], "offline": true },
    "public": ["/webhooks/"]
  }
}
```

| Field | |
|---|---|
| `id`, `version` | the app id (the same as `graft.json`'s) and a semantic version; a deployment is identified by its package digest |
| `compatibilityDate`, `compat` | runtime semantics, as for Cloudflare Workers; `compat: ["nodejs"]` for Node.js APIs |
| `main` | the built entry in the package; default `worker/index.js`, written by `rootstock build` |
| `resources` | bindings by name: `sql` (with `migrations`), `blob`, `kv`, `queue`; `kv`/`blob` with `shared` and `access` ask for a resource another app owns |
| `schedules` | five-field cron, with an IANA time zone |
| `secrets`, `vars` | secrets the host sets (never in the package), plain strings |
| `egress` | origins the worker may `fetch`; nothing else is reachable |
| `auth.scopes` | what the backend offers; `principals` among `user`, `app`, `host`, `anonymous` (default `user`, `app`) |
| `auth.requests` | `app`: permissions for the app's own identity; `delegate`: the most it may do for users (`app:<id>:<scope>`, `host:<scope>`, `infra:<type>:<name>#r` or `#rw`); `offline` |
| `auth.public` | path prefixes served without credentials, such as webhooks |
| `limits` | `cpuMs`, `subrequests` asked per request; capped by the tenant. `subrequests` (default 1000) counts binding calls, `env.RS` calls and `fetch()` in one request or event, on both platforms; past it the call throws and the request fails with `E_LIMIT_EXCEEDED`. `cpuMs` is not enforced (see the security model) |

`rootstock check` validates the manifest against its JSON Schema and more, and reads the worker's own source: an `env.X` that is no resource, secret or var warns (it would be undefined), and a `requireScope`/`hasScope` with a scope missing from `auth.scopes` is an error (no caller could have it). `rootstock check --against active` also compares your migrations with those of the deployed version. See [Identity and authorization](auth.md) for scopes and principals.

## 3. The worker

```ts
import { defineWorker, requireScope, requireUser } from "@graftweb/rootstock";
import type { BlobStore, Queue, SqlDatabase } from "@graftweb/rootstock";

interface Env {
  DB: SqlDatabase;
  FILES: BlobStore;
  JOBS: Queue<{ noteId: number }>;
  MAIL_KEY: string;
  MAX_NOTES: string;
}

export default defineWorker<Env>({
  async fetch(request, env, ctx) {
    const url = new URL(request.url);              // the app's own path: https://<gateway>/notes?…
    if (url.pathname === "/notes" && request.method === "GET") {
      requireScope(ctx, "notes.read");             // 403 E_FORBIDDEN unless the principal has it
      const user = requireUser(ctx);               // 401 unless a user is behind the request
      const { results } = await env.DB.prepare("SELECT id, text FROM notes WHERE user_id = ? ORDER BY id DESC").bind(user).all();
      return Response.json({ notes: results });
    }
    if (url.pathname === "/notes" && request.method === "POST") {
      requireScope(ctx, "notes.write");
      const user = requireUser(ctx);
      const { text } = (await request.json()) as { text: string };
      const row = await env.DB.prepare("INSERT INTO notes (user_id, text) VALUES (?, ?) RETURNING id").bind(user, text).first<{ id: number }>();
      await env.JOBS.send({ noteId: row!.id });
      return Response.json(row, { status: 201 });
    }
    return new Response("not found", { status: 404 });
  },

  async queue(batch, env) {
    for (const m of batch.messages) {
      // … index m.body.noteId …
      m.ack();
    }
  },

  async scheduled(event, env) {
    // event.name === "digest": runs as the app itself (kind "app")
  },
});
```

- `ctx.principal` is who the request is from, as the gateway established it: `kind`, `userId`, `appId` (the source or acting app), `scopes` (already the final intersection), `claims` (what the host passed through). The worker never sees a token; `Authorization`, `Cookie` and `Rootstock-*` request headers are removed, and `Set-Cookie` is removed from responses (all apps share the gateway's origin). Responses also get `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`: a page an app serves runs in an opaque origin, so serve front ends from the host, not from the gateway.
- `requireScope(ctx, ...scopes)` throws `E_FORBIDDEN` (`detail.missing`), `requireUser(ctx)` throws `E_UNAUTHENTICATED` and returns the user id, `hasScope(principal, scope)` only tests. `defineWorker` turns a thrown `RootstockError` into its JSON error response; any other uncaught error is a 500 `E_INTERNAL`.
- **Data belongs to the app, not to the user.** Rootstock separates tenants and apps; scoping rows to `userId` is the worker's job, as above.
- `ctx.waitUntil(promise)` keeps work going after the response; do not rely on `env.RS` there (its per-request handle stops working at the request's time limit).
- Platform events go to `scheduled` and `queue`. A worker without those handlers gets them in `fetch` as `POST /__rootstock/events/<type>`; if you handle them there, check `ctx.principal.kind === "app"` and `ctx.principal.appId` is your own app, because the path alone proves nothing.
- A request has 30 s of wall-clock time until its response headers, scheduled and queue handlers 15 minutes (`E_LIMIT_EXCEEDED`); request bodies are at most 100 MB; each app has a request rate limit, and each caller (a user, an app, a client address) a share of it (`E_RATE_LIMITED`, with `Retry-After`).

## 4. Bindings

| Binding | Shape |
|---|---|
| `sql` | `SqlDatabase`, a subset of Cloudflare D1: `prepare(sql).bind(...).all() / first() / run() / raw()`, `batch([...])` (atomic, the only transaction), `exec(sql)`. SQLite dialect. One database per binding |
| `blob` | `BlobStore`, a subset of R2: `get` (with `range`, `onlyIf`), `head`, `put` (with `onlyIf`), `delete`, `list` |
| `kv` | `KvStore`: `get`, `getWithMetadata`, `put` (with `ttlSeconds`), `delete`, `list`. Eventually consistent, last write wins: a write can take a few seconds to show in reads elsewhere |
| `queue` | `Queue`: `send`, `sendBatch` (with `delaySeconds`, `dedupKey`); delivered at least once, unordered, to the `queue` handler. In `rootstock.json`: `maxRetries` (default 3) and `deadLetter` (default true); `maxBatchSize` (1–100, default 10), `maxWaitMs` (how long a partial batch waits for more, 0–60000, default 0) and `maxConcurrency` (batches in delivery at once, 1–10, default 1), as in Cloudflare Queues; `backlogAlert`, a backlog that raises an alert in the app's log. At most 100,000 messages wait per queue |
| secrets, vars | strings in `env` |
| `env.RS` | `tenantId`, `appId`, `deployment`, `resources` (the host's decision on each), and `app(id)`, `host()`, `asUser(userId)` |

A resource the host did not grant is absent from `env`; `env.RS.resources[name]` says why. `@graftweb/rootstock` exports the interfaces' types.

## 5. Migrations

`migrations/0001_init.sql`:

```sql
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX notes_user ON notes (user_id, id);
```

Files are `NNNN_<name>.sql`, applied in order, each in one transaction, before a deployment becomes active; if one fails, nothing switches. An applied migration is never edited: add a new one. `rootstock check` warns on `DROP` and `RENAME` (one active backend at a time means old code may still run against the new schema while a deployment switches: expand first, contract later) and refuses transaction statements.

## 6. Other apps and the host

```ts
// For the same user, within what the user and this app's grant allow:
const res = await env.RS.app("com.acme.mail").fetch("https://mail/send", { method: "POST", body });
// With this app's own permissions (cron, maintenance):
await env.RS.app("com.acme.mail", { as: "app" }).fetch("https://mail/outbox/flush", { method: "POST" });
// The host backend:
const me = await env.RS.host().fetch("https://host/profile");
// For a user who is away (needs the offline grant and the user's consent):
await env.RS.asUser(userId).app("com.acme.mail").fetch("https://mail/send", { method: "POST", body });
```

The URL's origin is ignored; the path and query go to the target. See [App to app](auth.md#app-to-app).

## 7. Run it locally

```sh
npx rootstock check notes
npx rootstock dev notes
```

`rootstock dev` runs Rootstock on `workerd` (port 8787, data in `notes/.rootstock/dev`), registers a local tenant `dev` with a key of its own, deploys `notes` on every change, and grants everything the app asks for. Secrets come from `notes/.dev.vars` (`MAIL_KEY=…`). It also runs a local host on port 8788, which signs assertions for a default user:

```sh
curl -X POST localhost:8788/apps/com.example.notes/notes -H 'content-type: application/json' -d '{"text":"hi"}'
curl localhost:8788/apps/com.example.notes/notes -H 'x-dev-user: someone-else'
```

The terminal shows the app's log as it happens: each request with its status and time, each event, and whatever the worker prints with `console.*` or throws. Against a deployed Rootstock, `rootstock logs --follow` shows the same.

`POST localhost:8788/token` with `{ "app": "com.example.notes", "azp": "com.example.notes", "sub": "u1" }` returns a token, for a host page under development.

Rootstock refuses a deployment whose already-applied migration was edited (`E_MIGRATION_CHANGED`), in development too. Add a new migration instead, or, when the local data does not matter, restart with `rootstock dev notes --reset`: it deletes the local databases, KV and blobs before starting, and applies every migration from scratch.

`rootstock dev` prints the environment the admin commands below need for the local tenant.

## 8. From the front end

With Graft, the host proxies the call and vouches for the app; the app holds no credential and needs no `connect-src`:

```ts
import { connect } from "@graftweb/app";
import { backend } from "@graftweb/rootstock-graft/app";

const app = await connect();
const res = await backend(app).fetch("/notes", { method: "POST", body: JSON.stringify({ text }), headers: { "content-type": "application/json" } });
```

In `graft.json`, list `rootstock.fetch` in `uses.methods`. The host side is in [Getting started: host](getting-started-host.md#6-tokens-for-users). Without Graft, a front end calls `<gateway>/<tenant>/<appId>/<path>` with a token its host backend gives it.

## 9. Deploy

```sh
npx rootstock build notes     # .rootstock/com.example.notes-0.1.0.rootstock, and its digest
npx rootstock deploy notes --url https://rs.example.com --key "$ROOTSTOCK_ADMIN_KEY"
```

Or the host publishes it from its backend (`admin.putPackage`, `admin.deploy`). Until the host grants what `rootstock.json` asks for, those parts stay off: `GET /v1/apps/{id}/auth-requests` lists what is missing.

## 10. Manage it

These commands take the same `--url` and `--key` (or `--tenant` and `--private-key`) as `deploy`, or `ROOTSTOCK_URL`, `ROOTSTOCK_ADMIN_KEY`, `ROOTSTOCK_TENANT` and `ROOTSTOCK_PRIVATE_KEY`. The app is `--app <id>`, or the id in `./rootstock.json`. `--json` prints what the gateway answered.

```sh
npx rootstock deployments                  # newest first; * marks the active one
npx rootstock rollback                     # back to the deployment active before this one; or --to <deployment>
npx rootstock deploy . --app com.example.notes--draft-1   # a draft: an app of its own, with its own data and grant
npx rootstock promote com.example.notes--draft-1          # the draft's package becomes the app's next deployment
npx rootstock describe                     # version, scopes, public paths, API description
npx rootstock secrets list                 # set or not, when, a fingerprint; never the value
npx rootstock secrets set MAIL_KEY < mail-key.txt         # the value from stdin, or as the next argument
npx rootstock grant show                   # the grant, and what the active version asks for that it lacks
```

A rollback switches code only: the database keeps its schema, so rolling back to code that expects an older one fails with `E_SCHEMA_MISMATCH` unless you pass `--allow-schema-mismatch`.
