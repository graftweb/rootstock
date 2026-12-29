# Getting started: app

A Mini App's backend is a worker module, a `rootstock.json` and, for SQL, migrations. It sits next to the app's front end; the two share the app id. This page writes a small notes backend, runs it locally and calls it from the front end.

## 1. Files

```text
notes/
  graft.json            the front end's manifest (Graft), id "com.example.notes"
  index.html
  rootstock.json        the backend's manifest, the same id
  rootstock-env.d.ts    the worker's Env type, generated from rootstock.json (rootstock types)
  server/index.ts       the worker
  migrations/0001_init.sql
```

```sh
npm install @graftweb/rootstock
npm install -D @graftweb/rootstock-cli @graftweb/rootstock-server workerd   # the last two run Rootstock locally (rootstock dev)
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
| `resources` | bindings by name: `sql` (with `migrations`), `blob`, `kv`, `queue`; `kv`/`blob` with `shared` and `access` ask for a resource another app owns; `sql` with `exports` lets other apps read it, `sql` with `readFrom` reads another app's (section 4) |
| `schedules` | five-field cron, with an IANA time zone |
| `secrets`, `vars` | secrets the host sets (never in the package), plain strings |
| `egress` | origins the worker may `fetch`; nothing else is reachable |
| `auth.scopes` | what the backend offers; `principals` among `user`, `app`, `host`, `anonymous` (default `user`, `app`) |
| `auth.requests` | `app`: permissions for the app's own identity; `delegate`: the most it may do for users (`app:<id>:<scope>`, `host:<scope>`, `infra:<type>:<name>#r` or `#rw`); `offline` |
| `auth.public` | path prefixes served without credentials, such as webhooks |
| `provenance` | where the package comes from: `source { digest, url? }` and `builder`; `rootstock build --source` writes it (section 9) |
| `limits` | `cpuMs`, `subrequests` asked per request; capped by the tenant. `subrequests` (default 1000) counts binding calls, `env.RS` calls and `fetch()` in one request or event, on both platforms; past it the call throws and the request fails with `E_LIMIT_EXCEEDED`. `cpuMs` is not enforced (see the security model) |

`rootstock check` validates the manifest against its JSON Schema and more, and reads the worker's own source: an `env.X` that is no resource, secret or var warns (it would be undefined), and a `requireScope`/`hasScope` with a scope missing from `auth.scopes` is an error (no caller could have it). `rootstock check --against active` also compares your migrations with those of the deployed version. See [Identity and authorization](auth.md) for scopes and principals.

## 3. The worker

```sh
npx rootstock types notes      # notes/rootstock-env.d.ts: the Env of rootstock.json's resources, secrets and vars
```

```ts
import { defineWorker, router } from "@graftweb/rootstock";
import type { Env } from "../rootstock-env";

const api = router<Env>()
  // A string is the scope the route needs (403 E_FORBIDDEN otherwise); user: true needs a signed-in user (401).
  .get("/notes", { scope: "notes.read", user: true }, async (request, env, ctx) => {
    const { results } = await env.DB.prepare("SELECT id, text FROM notes WHERE user_id = ? ORDER BY id DESC").bind(ctx.principal.userId!).all();
    return Response.json({ notes: results });
  })
  .post("/notes", { scope: "notes.write", user: true }, async (request, env, ctx) => {
    const { text } = (await request.json()) as { text: string };
    const row = await env.DB.prepare("INSERT INTO notes (user_id, text) VALUES (?, ?) RETURNING id").bind(ctx.principal.userId!, text).first<{ id: number }>();
    await env.JOBS.send({ noteId: row!.id });
    return Response.json(row, { status: 201 });
  })
  .delete("/notes/:id", "notes.write", async (request, env, ctx) => {
    await env.DB.prepare("DELETE FROM notes WHERE id = ? AND user_id = ?").bind(Number(ctx.params.id), ctx.principal.userId ?? "").run();
    return new Response(null, { status: 204 });
  });

export default defineWorker<Env>({
  fetch: api.fetch,                                // request.url is the app's own path: https://<gateway>/notes?…

  async queue(batch, env) {
    for (const m of batch.messages) {
      // … index (m.body as { noteId: number }).noteId …
      m.ack();
    }
  },

  async scheduled(event, env) {
    // event.name === "digest": runs as the app itself (kind "app")
  },

  async health(event, env) {
    // before this deployment takes traffic: throw (or return a non-2xx) to keep the active one
    await env.DB.prepare("SELECT count(*) FROM notes").first();
  },
});
```

- `rootstock types` writes `rootstock-env.d.ts` next to `rootstock.json`. It has one member per resource (`SqlDatabase`, `KvStore`, `BlobStore`, `Queue`), secret (optional unless `required`) and var. `rootstock dev` rewrites the file whenever the manifest changes. Commit it, or generate it before type-checking.
- `router<Env>()` has `get`, `post`, `put`, `patch` and `delete`. A pattern is `/notes/:id` (`ctx.params.id`, decoded) or ends in `/*` (`ctx.params["*"]`, the rest of the path). An unknown path answers 404 `E_NOT_FOUND`; a known path with another method answers 405 with `Allow`. `HEAD` runs the `GET` route. Without the router, write `fetch` yourself and call `requireScope` and `requireUser`.
- `ctx.principal` is who the request is from, as the gateway established it: `kind`, `userId`, `appId` (the source or acting app), `scopes` (already the final intersection), `claims` (what the host passed through). The worker never sees a token; `Authorization`, `Cookie` and `Rootstock-*` request headers are removed, and `Set-Cookie` is removed from responses (all apps share the gateway's origin). Responses also get `Access-Control-Allow-Origin: *` (the gateway answers CORS preflights itself, and a worker's own CORS headers are replaced there), `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`: a page an app serves runs in an opaque origin, so serve front ends from the host, not from the gateway. When the deployment has [app origins](app-origins.md), the app also has an origin of its own where it may serve pages and keep `__Host-` cookies.
- `requireScope(ctx, ...scopes)` throws `E_FORBIDDEN` (`detail.missing`, and `detail.permissions` in full names), or the code of the reason the gateway took the scope away, `E_SCOPE_NOT_GRANTED` or `E_CONSENT_REQUIRED` ([When a permission is missing](auth.md#when-a-permission-is-missing)), `requireUser(ctx)` throws `E_UNAUTHENTICATED` and returns the user id, `hasScope(principal, scope)` only tests. `defineWorker` turns a thrown `RootstockError` into its JSON error response; any other uncaught error is a 500 `E_INTERNAL`.
- **Data belongs to the app, not to the user.** Rootstock separates tenants and apps; scoping rows to `userId` is the worker's job, as above.
- `ctx.waitUntil(promise)` keeps work going after the response; do not rely on `env.RS` there: its per-request handle stops at the request's time limit with `E_CONTEXT_EXPIRED`, also in a streamed response that goes on longer. The bindings keep working.
- `health` is the smoke check of a new deployment: after its migrations and before it takes any traffic, the platform loads it and calls `health` (10 s, loading included). Returning nothing or a 2xx passes; throwing, another status or no answer fails the deployment with `E_DEPLOY_CHECK_FAILED` and the active deployment stays. Without `health`, loading the worker is the check (a module that throws at its top level fails it). Rollbacks are not checked.
- Platform events go to `scheduled`, `queue` and `health`. A worker without those handlers gets them in `fetch` as `POST /__rootstock/events/<type>`; if you handle them there, check `ctx.principal.kind === "app"` and `ctx.principal.appId` is your own app, because the path alone proves nothing.
- A request has 30 s of wall-clock time until its response headers, scheduled and queue handlers 10 minutes (`E_LIMIT_EXCEEDED`); request bodies are at most 100 MB; each app has a request rate limit, and each caller (a user, an app, a client address) a share of it (`E_RATE_LIMITED`, with `Retry-After`).

## 4. Bindings

| Binding | Shape |
|---|---|
| `sql` | `SqlDatabase`, a subset of Cloudflare D1: `prepare(sql).bind(...).all() / first() / run() / raw()`, `batch([...], { expect? })` (atomic, the only transaction; `expect: [{ index, changes?, rows? }]` rolls it back unless those statements change or return that many rows, a count or `{ min, max }`), `exec(sql)`, `withBudget({ rowsRead })` (the same database, whose statements fail past that many rows read). SQLite dialect. One database per binding |
| `blob` | `BlobStore`, a subset of R2: `get` (with `range`, `onlyIf`), `head`, `put` (with `onlyIf`), `delete`, `list` |
| `kv` | `KvStore`: `get`, `getWithMetadata`, `put` (with `ttlSeconds`), `delete`, `list`. Eventually consistent, last write wins: a write can take a few seconds to show in reads elsewhere |
| `queue` | `Queue`: `send`, `sendBatch` (with `delaySeconds`, `dedupKey`); delivered at least once, unordered, to the `queue` handler. In `rootstock.json`: `maxRetries` (default 3) and `deadLetter` (default true); `maxBatchSize` (1–100, default 10), `maxWaitMs` (how long a partial batch waits for more, 0–60000, default 0) and `maxConcurrency` (batches in delivery at once, 1–10, default 1), as in Cloudflare Queues; `backlogAlert`, a backlog that raises an alert in the app's log. At most 100,000 messages wait per queue |
| secrets, vars | strings in `env` |
| `env.RS` | `tenantId`, `appId`, `deployment`, `resources` (the host's decision on each), and `app(id)`, `host()`, `asUser(userId)`, `audit(entry)` |

A resource the host did not grant is absent from `env`; `env.RS.resources[name]` says why. `@graftweb/rootstock` exports the interfaces' types.

**Round trips.** Each call on a binding is one round trip from your worker to the platform and on to the resource's Durable Object. For SQL, that means each `all()`, `first()`, `run()`, `raw()`, `batch()` and `exec()`. `meta.durationMs` counts only the time SQLite spent, not the trip. On workerd a call adds about half a millisecond. On Cloudflare it adds the distance to the object, which stays where it was created. For an app's SQL database, that is usually near whoever ran the first deployment, since its migrations created the database. The trip takes a few milliseconds nearby and tens of milliseconds across continents. Calls made one after another add up, so for a request that reads several things:

- put the statements in one `db.batch([...])`. It is one round trip, the results come back in order, and it is atomic, so keep it short;
- write one query with a `JOIN` or `IN (…)` rather than one query per row;
- start independent calls to different resources together (`Promise.all`). Calls to the same database still run one at a time there, but their trips overlap.

**Budgets.** `db.withBudget({ rowsRead: 100_000 })` gives the same database, where a statement that reads more rows than that fails with `E_SQL_BUDGET_EXCEEDED` and leaves no writes behind (in a batch, the whole batch is rolled back). Use it where a query is built from user input, such as a report's filters, so that one bad query fails instead of holding up the database. A statement is checked as it returns rows, so a runaway query is stopped. A statement that returns nothing until it is done, such as an aggregate, a sort or a write, is checked only at the end: it fails, but only after doing its work. `exec()` takes no budget. In `@graftweb/rootstock/testing` the budget counts the rows returned, because `node:sqlite` does not report the rows read.

**Search in SQL.** Two virtual table modules are available: `fts5` for full-text search and `rtree` (and `rtree_i32`) for ranges and boxes. Both work in migrations and at run time. `fts3`, `fts4` and `geopoly` are refused with `E_SQL` ("not authorized"), and `@graftweb/rootstock/testing` refuses them too. Table-valued JSON functions (`json_each`, `json_tree`) work. For Chinese, Japanese or any text without spaces between words, use `tokenize = 'trigram'`: it matches any substring of three characters or more. The default `unicode61` splits on spaces and punctuation only, so it does not find a word inside such text. An external-content table kept in step by triggers on its base table works. A trigger on the virtual table itself does not (SQLite's rule).

```sql
CREATE VIRTUAL TABLE notes_fts USING fts5(text, content = 'notes', content_rowid = 'rowid', tokenize = 'trigram');
CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN INSERT INTO notes_fts (rowid, text) VALUES (new.rowid, new.text); END;
-- SELECT … FROM notes_fts WHERE notes_fts MATCH ?
```

**Reading another app's database.** An app can read, never write, the SQL database of another app of the tenant. The app that owns the database lists what it offers in `exports`. Prefer views named `api_*`: they are the contract, and the owner can change its tables behind them.

```json
"resources": { "DB": { "type": "sql", "exports": ["api_orders"] } }
```

```sql
-- in one of the owner's migrations
CREATE VIEW api_orders AS SELECT id, customer_id, total, status FROM orders;
```

The reader names the app and its binding, and asks for the permission the host must grant:

```json
"resources": { "ORDERS": { "type": "sql", "readFrom": { "app": "com.acme.orders", "binding": "DB" }, "reason": "show a customer's orders" } },
"auth": { "requests": { "app": ["infra:sql:com.acme.orders/DB#r"] } }
```

- Only reads run, through `prepare()` and `batch()`. A statement that starts as a write (`INSERT`, `UPDATE`, `DELETE`, `CREATE`, …) fails with `E_FORBIDDEN` before it runs; one that writes anyway (`WITH … INSERT`) fails with `E_FORBIDDEN` and is rolled back. `exec()` is refused with `E_FORBIDDEN`.
- Every statement has a budget: at most 1,000,000 rows read (`READ_FROM_ROWS_READ`), or less with `withBudget`. It runs on the owner's database, which it must not hold up. Past it, `E_SQL_BUDGET_EXCEEDED`.
- The binding is in `env` only while the grant has `infra:sql:<app>/<binding>` with `["r"]`. A call fails with `E_NO_DEPLOYMENT` while the owner has no active deployment (it is uninstalled, say), and with `E_FORBIDDEN` while its active manifest does not list `exports` for the binding.
- `exports` says what is stable; it does not hide the rest. Read only what it lists.
- The owner runs the migrations and holds the quota. The reader has neither. The rows a reader reads count in the owner's database usage (`reads` in `GET /v1/apps/{id}/usage`), and its calls in the reader's metrics (`sqlCalls`). A write that was rolled back counts nowhere.
- Each binding is its own database, so a query cannot join the reader's tables with the owner's. Read both and join them in the worker.
- The reader sees the schema the owner has now. A deployment of the owner can change it under the reader. Views that keep their columns are what make that safe.

The bindings follow Cloudflare's closely but are not identical, so code written for both should stay inside what they share. KV `list` answers `{ keys, list_complete, cursor? }`, as on Cloudflare. A blob's custom metadata is `meta` (R2: `customMetadata`) and its `uploaded` time is epoch milliseconds (R2: a `Date`).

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

When the host describes its API with OpenAPI (`admin.putHostApi`), type your calls to it:

```sh
npx rootstock types notes --host-api gateway   # with --url and --key as deploy; or --host-api openapi.json
```

```ts
import type { HostClient } from "../rootstock-host";

const host = env.RS.host() as HostClient;
const me = await (await host.fetch("/profile")).json(); // the type of the host's answer
```

`notes/rootstock-host.d.ts` has one `fetch` overload per operation of the document (other methods than GET need `method`), `HostSchemas` and `HostApi` (each operation's request and response bodies). Calls the document does not describe stay untyped. Run it again when the host's API changes; `rootstock dev` leaves this file alone.

### Audit entries

Record what people do with your app's data next to what administrators do with the platform:

```ts
await env.RS.audit({ action: "invoice.approve", target: invoice.id, detail: { amount: invoice.amount } });
```

The entry goes to the tenant's audit log (`GET /v1/audit?source=app`) with the app as the actor, and the user, the apps the request came through and the request id that the platform knows, so it cannot be written in anyone else's name. It cannot be changed or deleted. `action` is your own word (letters, digits, `_`, `-`, dot-separated, at most 64), `target` at most 256 characters, `detail` a JSON object; the whole entry at most 4 KiB. It throws `E_REQUEST_INVALID` otherwise, and `E_RATE_LIMITED` past 2 entries a second (burst 20) for one user, or 20 a second (burst 100) for the app. Uncaught, the error is the response. In tests, `t.audits` holds what the worker wrote.

## 7. Run it locally

```sh
npx rootstock check notes
npx rootstock dev notes
```

`rootstock dev` runs Rootstock on `workerd` (port 8787, data in `notes/.rootstock/dev`), registers a local tenant `dev` with a key of its own, deploys `notes` on every change, and grants everything the app asks for. Secrets come from `notes/.dev.vars`, one `NAME=value` per line: create it before the first run when the manifest has a `required` secret (here `MAIL_KEY=…`), or the deployment fails with `E_SECRET_MISSING` until you do. Keep `.dev.vars` and `.rootstock/` out of version control. It also runs a local host on port 8788, which signs assertions for a default user:

```sh
curl -X POST localhost:8788/apps/com.example.notes/notes -H 'content-type: application/json' -d '{"text":"hi"}'
curl localhost:8788/apps/com.example.notes/notes -H 'x-dev-user: someone-else'
```

The terminal shows the app's log as it happens: each request with its status and time, each event, and whatever the worker prints with `console.*` or throws. Against a deployed Rootstock, `rootstock logs --follow` shows the same.

`POST localhost:8788/token` with `{ "app": "com.example.notes", "azp": "com.example.notes", "sub": "u1" }` returns a token, for a host page under development.

Rootstock refuses a deployment whose already-applied migration was edited (`E_MIGRATION_CHANGED`), in development too. Add a new migration instead, or, when the local data does not matter, restart with `rootstock dev notes --reset`: it deletes the local databases, KV and blobs before starting, and applies every migration from scratch.

`rootstock dev` prints the environment the admin commands below need for the local tenant.

### Unit tests

`@graftweb/rootstock/testing` runs the worker in Node.js (22.13 or later: SQL uses `node:sqlite`). It gives the worker in-memory bindings for `rootstock.json` with the migrations applied, and calls it with a principal of your choosing:

```ts
// notes/test/notes.test.ts; run vitest from the directory that holds notes/ (dir is relative to it)
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTestEnv, type TestEnv } from "@graftweb/rootstock/testing";
import type { Env } from "../rootstock-env";
import worker from "../server/index";

let t: TestEnv<Env>;
beforeEach(async () => (t = await createTestEnv<Env>({ dir: "notes", secrets: { MAIL_KEY: "test" } })));
afterEach(() => t.close());

it("keeps notes per user", async () => {
  await t.fetch(worker, "/notes", { method: "POST", body: JSON.stringify({ text: "hi" }), principal: { userId: "alice" } });
  const res = await t.fetch(worker, "/notes", { principal: { userId: "bob", scopes: ["notes.read"] } });
  expect(await res.json()).toEqual({ notes: [] });
  expect(t.queues.JOBS!.pending).toHaveLength(1);   // then: await t.deliver(worker, "JOBS")
});
```

- `principal` is merged over a signed-in `test-user` with every scope (`kind: "user-delegated"`); `"anonymous"` is nobody. `t.fetch` resolves after the response and every `ctx.waitUntil` promise.
- `t.deliver(worker, binding)` runs the `queue` handler on the pending messages as the app. It returns `{ acked, retried }`, and retried messages stay pending. `t.scheduled(worker, name)` runs a schedule of the manifest.
- `t.env` holds the bindings for direct checks (`t.env.DB.prepare(…)`), with the manifest's vars and the `secrets` you pass. A missing required secret fails with `E_SECRET_MISSING`. `env.RS.app(id)` and `env.RS.host()` call the `apps` and `host` stand-ins you pass; `env.RS.audit()` checks each entry as Rootstock does and keeps it in `t.audits`.
- For a `readFrom` binding, `migrations` (by binding name) holds the SQL that builds the other app's database: its migrations, then rows. The binding is read-only after it, as on the platform: a write and `exec()` fail with `E_FORBIDDEN`.
- The SQL binding enforces what Rootstock does: one statement per `prepare`, no transaction statements (`E_SQL_TX_UNSUPPORTED`), and an atomic `batch`. Quotas, rate limits, egress and isolation are not modelled. `rootstock dev` and the conformance suite cover those.

## 8. From the front end

With Graft, the host proxies the call and vouches for the app; the app holds no credential and needs no `connect-src`:

```ts
import { connect } from "@graftweb/app";
import { backend } from "@graftweb/rootstock-graft/app";

const app = await connect();
const res = await backend(app).fetch("/notes", { method: "POST", body: JSON.stringify({ text }), headers: { "content-type": "application/json" } });
```

Bodies may be streams both ways (`body: file.stream()`, `res.body`); Graft carries them between frames as PortStreams. An app without a build step copies `@graftweb/rootstock-graft/app.bundle.js`, one self-contained module, into its package and imports it by path.

In `graft.json`, list `rootstock.fetch` in `uses.methods`. The host side is in [Getting started: host](getting-started-host.md#6-tokens-for-users). Without Graft, a front end calls `<gateway>/<tenant>/<appId>/<path>` with a token its host backend gives it.

## 9. Deploy

```sh
npx rootstock build notes     # .rootstock/com.example.notes-0.1.0.rootstock, and its digest
npx rootstock deploy notes --url https://rs.example.com --key "$ROOTSTOCK_ADMIN_KEY"
```

With Vite, `plugins: [graft(), rootstock()]` (`@graftweb/rootstock-cli/vite`) makes `vite build` write the `.rootstock` next to the `.graft`.

A tool that changes the app later (an AI that improves it, a teammate fixing what runs) needs the source of the deployed version, not only its bundle. `rootstock build notes --source` (`rootstock({ source: true })` with Vite) also packs `rootstock.json`, `package.json` and its lock file, the migrations and the app's own files in the bundle under `source/`, and records their digest in the packaged manifest's `provenance` (`--source-url` adds where the source is kept, such as a repository at a commit). Rootstock never loads `source/`; `GET /v1/apps/{id}/packages/active/source` (`admin.getPackageSource`) gives it back as a ZIP, and `rootstock describe` shows the provenance.

Or the host publishes it from its backend (`admin.putPackage`, `admin.deploy`). Until the host grants what `rootstock.json` asks for, those parts stay off: `GET /v1/apps/{id}/auth-requests` lists what is missing.

## 10. Manage it

These commands take the same `--url` and `--key` (or `--tenant` and `--private-key`) as `deploy`, or `ROOTSTOCK_URL`, `ROOTSTOCK_ADMIN_KEY`, `ROOTSTOCK_TENANT` and `ROOTSTOCK_PRIVATE_KEY`. The app is `--app <id>`, or the id in `./rootstock.json`. `--json` prints what the gateway answered.

```sh
npx rootstock deployments                  # newest first; * marks the active one
npx rootstock rollback                     # back to the deployment active before this one; or --to <deployment>
npx rootstock deploy . --app com.example.notes--draft-1   # a draft: an app of its own, with its own data and grant
npx rootstock promote com.example.notes--draft-1          # the draft's package becomes the app's next deployment
npx rootstock describe                     # version, scopes, public paths, API description, provenance
npx rootstock secrets list                 # set or not, when, a fingerprint; never the value
npx rootstock secrets set MAIL_KEY < mail-key.txt         # the value from stdin, or as the next argument
npx rootstock grant show                   # the grant, and what the active version asks for that it lacks
```

A rollback switches code only: the database keeps its schema, so rolling back to code that expects an older one fails with `E_SCHEMA_MISMATCH` unless you pass `--allow-schema-mismatch`.

### Canary deployments

```sh
npx rootstock deploy notes --canary 10      # 10% of the requests go to the new deployment first
npx rootstock deployments                  # canary 10% (37/100, 0 failed)
npx rootstock canary promote               # or: canary abort
```

A canary passes the smoke check, then serves its share of the app's requests (from the gateway and from other apps; scheduled and queue events stay on the active deployment). After `--canary-requests` (default 100) it is promoted if at most `--canary-error-rate` (default 0.05) of them failed (5xx, timeouts, limit errors), and rolled back (`E_CANARY_FAILED`) as soon as that share can no longer be met; after `--canary-minutes` (default 30) it is decided on what it served by then. Until it ends, the app takes no other deployment or rollback. Its migrations ran before it started, so they must suit the active code too.
