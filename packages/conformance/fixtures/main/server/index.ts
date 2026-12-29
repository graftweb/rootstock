// The main conformance fixture: a plain worker (no SDK) that exposes each binding over HTTP and
// handles platform events on the wire, so the suite checks the platform and nothing else.
import { decodePrincipal, EVENTS_PATH, PRINCIPAL_HEADER, type AppAuditEntry, type BlobStore, type KvStore, type Principal, type Queue, type QueueEvent, type QueueEventResult, type RootstockPlatform, type ScheduledEvent, type SqlDatabase } from "@graftweb/rootstock-protocol";

interface Env {
  DB: SqlDatabase;
  CACHE: KvStore;
  SMALL: KvStore;
  SHARED?: KvStore;
  FILES: BlobStore;
  JOBS: Queue;
  SLOW: Queue;
  GREETING: string;
  RS: RootstockPlatform;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

/** The Rootstock error code of a thrown error or an error response. */
async function codeOf(e: unknown): Promise<string | undefined> {
  if (e instanceof Response) return ((await e.json().catch(() => ({}))) as { error?: { code?: string } }).error?.code;
  const err = e as { code?: string; message?: string };
  return err.code ?? /\bE_[A-Z_]+\b/.exec(String(err.message))?.[0];
}

async function attempt(fn: () => Promise<unknown>): Promise<Response> {
  try {
    return json({ ok: true, value: await fn() });
  } catch (e) {
    return json({ ok: false, code: await codeOf(e), message: String((e as Error).message ?? e) });
  }
}

function principalOf(request: Request): Principal {
  return decodePrincipal(request.headers.get(PRINCIPAL_HEADER) ?? "");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const key = (prefix: string) => decodeURIComponent(path.slice(prefix.length));

    if (path === EVENTS_PATH + "queue" && method === "POST") {
      const p = principalOf(request);
      const event = (await request.json()) as QueueEvent;
      if (event.queue === "SLOW") {
        const waited = Date.now() - Math.min(...event.messages.map((m) => m.timestamp));
        await env.DB.prepare("INSERT INTO batches (queue, size, waited) VALUES (?, ?, ?)").bind(event.queue, event.messages.length, waited).run();
        return json({});
      }
      const result: QueueEventResult = { retry: [] };
      for (const m of event.messages) {
        await env.DB.prepare("INSERT INTO received (id, body, attempts, kind) VALUES (?, ?, ?, ?)").bind(m.id, JSON.stringify(m.body), m.attempts, p.kind).run();
        const body = m.body as { failTimes?: number };
        if ((body.failTimes ?? 0) >= m.attempts) result.retry!.push({ id: m.id });
      }
      return json(result);
    }
    if (path === EVENTS_PATH + "scheduled" && method === "POST") {
      const p = principalOf(request);
      const event = (await request.json()) as ScheduledEvent;
      await env.DB.prepare("INSERT INTO ticks (name, at, kind) VALUES (?, ?, ?)").bind(event.name, event.scheduledTime, p.kind).run();
      return new Response(null, { status: 204 });
    }

    if (path === "/hello") return new Response(env.GREETING);
    if (path === "/whoami" || path === "/public/whoami") return json(principalOf(request));
    if (path === "/env") return json({ keys: Object.keys(env).sort(), resources: env.RS?.resources, tenantId: env.RS?.tenantId, appId: env.RS?.appId });
    if (path === "/headers") return json(Object.fromEntries(request.headers));
    if (path === "/origin/cookies") {
      const res = json({ cookie: request.headers.get("cookie"), url: request.url });
      res.headers.append("Set-Cookie", "__Host-session=1; Secure; Path=/; HttpOnly; SameSite=Lax");
      res.headers.append("Set-Cookie", "wide=2; Path=/");
      return res;
    }

    // SQL
    if (path === "/sql/items" && method === "POST") {
      const { id, name } = (await request.json()) as { id: string; name: string };
      return attempt(() => env.DB.prepare("INSERT INTO items (id, name) VALUES (?, ?) RETURNING id, name").bind(id, name).first());
    }
    if (path === "/sql/items" && method === "GET") return attempt(async () => (await env.DB.prepare("SELECT id, name FROM items ORDER BY id").all()).results);
    if (path === "/sql/query" && method === "POST") {
      const { sql } = (await request.json()) as { sql: string };
      return attempt(async () => (await env.DB.prepare(sql).all()).results);
    }
    if (path === "/sql/exec" && method === "POST") {
      const { sql } = (await request.json()) as { sql: string };
      return attempt(() => env.DB.exec(sql));
    }
    if (path === "/sql/batch-atomic") {
      const outcome = await attempt(() =>
        env.DB.batch([env.DB.prepare("INSERT INTO items (id, name) VALUES ('batch-1', 'a')"), env.DB.prepare("INSERT INTO items (id, name) VALUES ('batch-1', 'duplicate')")]),
      );
      const left = await env.DB.prepare("SELECT count(*) AS n FROM items WHERE id = 'batch-1'").first<number>("n");
      return json({ outcome: await outcome.json(), left });
    }
    // Take ?take= from a stock of 2 and record the move, only if there is enough: an expectation on the UPDATE.
    if (path === "/sql/batch-expect") {
      await env.DB.exec("CREATE TABLE IF NOT EXISTS stock (id TEXT PRIMARY KEY, qty INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS moves (qty INTEGER NOT NULL)");
      await env.DB.batch([env.DB.prepare("INSERT OR REPLACE INTO stock VALUES ('a', 2)"), env.DB.prepare("DELETE FROM moves")]);
      const take = Number(url.searchParams.get("take") ?? 1);
      const outcome = await attempt(() =>
        env.DB.batch(
          [env.DB.prepare("UPDATE stock SET qty = qty - ? WHERE id = 'a' AND qty >= ?").bind(take, take), env.DB.prepare("INSERT INTO moves (qty) VALUES (?)").bind(take)],
          { expect: [{ index: 0, changes: 1 }] },
        ),
      );
      const body = (await outcome.json()) as Record<string, unknown>;
      const qty = await env.DB.prepare("SELECT qty FROM stock WHERE id = 'a'").first<number>("qty");
      const moves = await env.DB.prepare("SELECT count(*) AS n FROM moves").first<number>("n");
      let detail: unknown;
      if (!body.ok) {
        try {
          await env.DB.batch([env.DB.prepare("UPDATE stock SET qty = qty WHERE id = 'none'")], { expect: [{ index: 0, changes: { min: 1 } }] });
        } catch (e) {
          detail = (e as { detail?: unknown }).detail;
        }
      }
      return json({ ok: body.ok, code: body.code, qty, moves, detail });
    }
    // Statement budgets: what a budget of 100 rows read stops, and that it leaves no writes behind.
    if (path === "/sql/budget") {
      await env.DB.exec("CREATE TABLE IF NOT EXISTS budget_rows (n INTEGER NOT NULL)");
      if ((await env.DB.prepare("SELECT count(*) AS n FROM budget_rows").first<number>("n")) === 0) {
        await env.DB.prepare("INSERT INTO budget_rows (n) WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000) SELECT x FROM c").run();
      }
      const db = env.DB.withBudget({ rowsRead: 100 });
      const sum = () => env.DB.prepare("SELECT sum(n) AS s FROM budget_rows").first<number>("s");
      const before = await sum();
      const tries: Record<string, () => Promise<unknown>> = {
        endless: () => db.prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c").all(),
        scan: () => db.prepare("SELECT count(*) AS n FROM budget_rows").first("n"),
        small: () => db.prepare("SELECT n FROM budget_rows WHERE rowid <= 10").raw(),
        update: () => db.prepare("UPDATE budget_rows SET n = n + 1").run(),
        batch: () => db.batch([db.prepare("UPDATE budget_rows SET n = n + 1 WHERE rowid = 1"), db.prepare("UPDATE budget_rows SET n = n + 1")]),
        invalid: () => env.DB.withBudget({ rowsRead: 0 }).prepare("SELECT 1").all(),
      };
      const out: Record<string, unknown> = {};
      for (const [name, run] of Object.entries(tries)) {
        try {
          const value = await run();
          out[name] = { ok: true, rows: Array.isArray(value) ? value.length : undefined };
        } catch (e) {
          const error = e as { code?: string; detail?: Record<string, unknown> };
          out[name] = { ok: false, code: error.code, budget: error.detail?.budget, index: error.detail?.index };
        }
      }
      return json({ ...out, unchanged: (await sum()) === before });
    }
    // Server-Timing: the app's own entry, kept, and three SQL calls and one KV call the platform counts.
    if (path === "/timing") {
      for (let i = 0; i < 3; i++) await env.DB.prepare("SELECT ? AS n").bind(i).first();
      await env.CACHE.get("timing");
      return new Response("ok", { headers: { "server-timing": 'own;desc="the app"' } });
    }
    if (path === "/sql/meta") return attempt(async () => (await env.DB.prepare("UPDATE items SET name = name WHERE 1").run()).meta.changes);
    if (path === "/sql/raw") return attempt(() => env.DB.prepare("SELECT 1 AS one, 'x' AS two").raw({ columnNames: true }));
    if (path === "/sql/bad") return attempt(() => env.DB.prepare("SELEC nothing").all());
    // Which virtual table modules SQL accepts: each one created, used and dropped, or its error code.
    if (path === "/sql/modules") {
      const tries: Record<string, string[]> = {
        fts5: ["CREATE VIRTUAL TABLE vt_fts5 USING fts5(body)", "INSERT INTO vt_fts5 (body) VALUES ('hello world')", "SELECT count(*) AS n FROM vt_fts5 WHERE vt_fts5 MATCH 'hello'"],
        "fts5 trigram": ["CREATE VIRTUAL TABLE vt_tri USING fts5(body, tokenize = 'trigram')", "INSERT INTO vt_tri (body) VALUES ('中文全文检索')", "SELECT count(*) AS n FROM vt_tri WHERE vt_tri MATCH '全文检'"],
        "fts5 unicode61": ["CREATE VIRTUAL TABLE vt_uni USING fts5(body, tokenize = 'unicode61')", "INSERT INTO vt_uni (body) VALUES ('中文全文检索')", "SELECT count(*) AS n FROM vt_uni WHERE vt_uni MATCH '全文检'"],
        rtree: ["CREATE VIRTUAL TABLE vt_rtree USING rtree(id, minX, maxX)", "INSERT INTO vt_rtree VALUES (1, 0, 10)", "SELECT count(*) AS n FROM vt_rtree WHERE minX <= 5 AND maxX >= 5"],
        fts4: ["CREATE VIRTUAL TABLE vt_fts4 USING fts4(body)"],
        fts3: ["CREATE VIRTUAL TABLE vt_fts3 USING fts3(body)"],
        geopoly: ["CREATE VIRTUAL TABLE vt_geo USING geopoly(a)"],
        json_each: ["SELECT count(*) AS n FROM json_each('[1,2,3]')"],
      };
      const out: Record<string, unknown> = {};
      for (const [name, statements] of Object.entries(tries)) {
        try {
          let last: unknown;
          for (const q of statements) last = (await env.DB.prepare(q).all()).results;
          out[name] = { ok: true, value: last };
        } catch (e) {
          out[name] = { ok: false, code: await codeOf(e), message: String((e as Error).message ?? e) };
        }
      }
      for (const t of ["vt_fts5", "vt_tri", "vt_uni", "vt_rtree"]) await env.DB.prepare("DROP TABLE IF EXISTS " + t).run().catch(() => {});
      return json(out);
    }
    if (path === "/sql/fill") {
      // About 100 KB in one statement: over a quota set just above the database's size.
      await env.DB.exec("CREATE TABLE IF NOT EXISTS fill (b BLOB)");
      const outcome = await attempt(() =>
        env.DB.prepare("INSERT INTO fill SELECT randomblob(1000) FROM (WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 100) SELECT i FROM c)").run(),
      );
      const rows = await env.DB.prepare("SELECT count(*) AS n FROM fill").first<number>("n");
      return json({ outcome: await outcome.json(), rows });
    }
    if (path === "/sql/free") return attempt(async () => (await env.DB.prepare("DELETE FROM fill").run()).meta.changes);

    // KV
    if (path.startsWith("/kv/")) {
      const k = key("/kv/");
      if (method === "PUT") return attempt(async () => env.CACHE.put(k, await request.text(), { metadata: { by: "conformance" } }));
      if (method === "DELETE") return attempt(() => env.CACHE.delete(k));
      return attempt(() => env.CACHE.getWithMetadata(k));
    }
    if (path === "/kv") return attempt(async () => (await env.CACHE.list({ prefix: url.searchParams.get("prefix") ?? "" })).keys.map((k) => k.name));
    if (path.startsWith("/kv-json/")) return attempt(() => env.CACHE.get(key("/kv-json/"), "json"));
    if (path === "/kv-fill" && method === "POST") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const n = Number(url.searchParams.get("n") ?? 0);
      return attempt(async () => {
        for (let i = 0; i < n; i++) await env.CACHE.put(prefix + String(i).padStart(3, "0"), String(i));
      });
    }
    if (path === "/kv-all") {
      return attempt(async () => {
        const names: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await env.CACHE.list({ prefix: url.searchParams.get("prefix") ?? "", limit: Number(url.searchParams.get("limit") ?? 1000), ...(cursor ? { cursor } : {}) });
          names.push(...page.keys.map((k) => k.name));
          cursor = page.cursor;
        } while (cursor);
        return names;
      });
    }
    if (path.startsWith("/shared/")) {
      const k = key("/shared/");
      return attempt(async () => {
        if (!env.SHARED) throw Object.assign(new Error("SHARED is not granted"), { code: "E_FORBIDDEN" });
        if (method === "PUT") return env.SHARED.put(k, await request.text());
        return env.SHARED.get(k);
      });
    }
    if (path.startsWith("/small/") && method === "PUT") {
      const k = key("/small/");
      return attempt(async () => env.SMALL.put(k, await request.text()));
    }

    // Blob
    if (path.startsWith("/blob/")) {
      const k = key("/blob/");
      if (method === "PUT") {
        const ct = request.headers.get("content-type") ?? undefined;
        return attempt(async () => env.FILES.put(k, await request.arrayBuffer(), { ...(ct ? { contentType: ct } : {}), meta: { by: "conformance" } }));
      }
      if (method === "DELETE") return attempt(() => env.FILES.delete(k));
      const offset = url.searchParams.get("offset");
      const length = url.searchParams.get("length");
      const o = await env.FILES.get(k, offset !== null ? { range: { offset: Number(offset), ...(length !== null ? { length: Number(length) } : {}) } } : {});
      if (!o) return json({ ok: false, code: "E_NOT_FOUND" }, 404);
      return new Response(o.body, { headers: { etag: o.etag, "x-size": String(o.size), "content-type": o.contentType ?? "application/octet-stream", "x-meta": JSON.stringify(o.meta ?? {}) } });
    }
    if (path.startsWith("/blob-stream/") && method === "PUT") {
      // A stream the app makes itself has no known length: size bytes, byte i = i % 251, in chunks of odd sizes.
      const k = key("/blob-stream/");
      const size = Number(url.searchParams.get("size"));
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= size) return controller.close();
          const n = Math.min(size - sent, 300_001);
          const chunk = new Uint8Array(n);
          for (let i = 0; i < n; i++) chunk[i] = (sent + i) % 251;
          sent += n;
          controller.enqueue(chunk);
        },
      });
      return attempt(() => env.FILES.put(k, body));
    }
    if (path.startsWith("/blob-head/")) return attempt(() => env.FILES.head(key("/blob-head/")));
    if (path.startsWith("/blob-if/") && method === "PUT") {
      const k = key("/blob-if/");
      const etag = url.searchParams.get("etagMatches") ?? "";
      return attempt(async () => env.FILES.put(k, await request.text(), { onlyIf: { etagMatches: etag } }));
    }
    if (path === "/blobs") {
      return attempt(async () => {
        const r = await env.FILES.list({ prefix: url.searchParams.get("prefix") ?? "", ...(url.searchParams.has("delimiter") ? { delimiter: "/" as const } : {}) });
        return { keys: r.objects.map((o) => o.key), prefixes: r.prefixes };
      });
    }

    // Queue and schedules
    if (path === "/queue" && method === "POST") return attempt(async () => env.JOBS.send(await request.json()));
    if (path === "/slow" && method === "POST") return attempt(async () => env.SLOW.sendBatch(await request.json()));
    if (path === "/slow/batches") return attempt(async () => (await env.DB.prepare("SELECT size, waited FROM batches ORDER BY rowid").all()).results);
    if (path === "/queue/received") return attempt(async () => (await env.DB.prepare("SELECT id, body, attempts, kind FROM received ORDER BY rowid").all()).results);
    if (path === "/ticks") return attempt(async () => (await env.DB.prepare("SELECT name, at, kind FROM ticks ORDER BY at").all()).results);

    // Egress
    if (path === "/egress/allowed") return attempt(async () => (await fetch("https://example.com/")).status);
    if (path === "/egress/denied") {
      return attempt(async () => {
        const r = await fetch("https://example.org/");
        if (!r.ok) throw r;
        return r.status;
      });
    }

    // App to app
    if (path === "/peer/whoami") return attempt(async () => {
      const r = await env.RS.app("conformance.peer").fetch("/whoami");
      if (!r.ok) throw r;
      return r.json();
    });
    // For a user who is not there (?user=): the peer's answer as it is.
    if (path === "/peer/offline") {
      const r = await env.RS.asUser(url.searchParams.get("user") ?? "").app("conformance.peer").fetch("/whoami");
      return json({ status: r.status, body: await r.json() });
    }
    // The peer's answer as it is, error or not: what an app sees of a refused call.
    if (path === "/peer/raw") {
      const r = await env.RS.app("conformance.peer").fetch(url.searchParams.get("path") ?? "/whoami");
      return json({ status: r.status, body: await r.json() });
    }
    if (path === "/peer/as-app") return attempt(async () => {
      const r = await env.RS.app("conformance.peer", { as: "app" }).fetch("/whoami");
      if (!r.ok) throw r;
      return r.json();
    });
    // Fan-out: one request calls several apps at once.
    if (path === "/fanout" && method === "POST") {
      const { apps } = (await request.json()) as { apps: string[] };
      const results = await Promise.all(
        apps.map(async (id) => {
          try {
            const r = await env.RS.app(id, { as: "app" }).fetch("/whoami?hold=1000");
            return r.ok ? { ok: true, appId: ((await r.json()) as Principal).appId } : { ok: false, code: await codeOf(r) };
          } catch (e) {
            return { ok: false, code: await codeOf(e), message: String((e as Error).message ?? e) };
          }
        }),
      );
      return json({ ok: true, value: results });
    }

    // Audit
    if (path === "/audit" && method === "POST") return attempt(async () => {
      await env.RS.audit((await request.json()) as AppAuditEntry);
      return null;
    });

    // Limits
    // Uncaught on purpose: the platform turns its own limit error into E_LIMIT_EXCEEDED.
    if (path === "/limits/subrequests") {
      for (let i = 0; i < 40; i++) await env.CACHE.get("limit-" + i);
      return json({ ok: true, value: 40 });
    }
    // A streamed answer that goes on past the wall clock (?ms=), then uses env.RS and a binding.
    if (path === "/limits/late") {
      const ms = Number(url.searchParams.get("ms") ?? 31_000);
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const line = (v: unknown) => controller.enqueue(new TextEncoder().encode(JSON.stringify(v) + "\n"));
          line({ started: true });
          await new Promise((r) => setTimeout(r, ms));
          const peer = await env.RS.app("conformance.peer").fetch("/whoami");
          line({ peer: { status: peer.status, code: ((await peer.json()) as { error?: { code?: string } }).error?.code } });
          line({ sql: await (await attempt(() => env.DB.prepare("SELECT 1 AS one").all())).json() });
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
    }
    if (path === "/limits/cpu") {
      let x = 0;
      for (let i = 0; i < 3e10; i++) x = (x + i) % 1000003;
      return json({ ok: true, value: x });
    }

    return json({ error: { code: "E_NOT_FOUND", message: method + " " + path } }, 404);
  },
};
