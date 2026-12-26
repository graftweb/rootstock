import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { startWorkerd, type Workerd } from "./workerd-harness.js";

/*
 * The infra module in a real workerd: bindings through the shim, migrations, admin API, queues
 * and schedules through the alarm, and persistence across a restart.
 */

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/infra/${name}`, import.meta.url));
const KEK = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

const APP = String.raw`
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
async function error(fn) { try { await fn(); return null; } catch (e) { return { name: e.name, code: e.code, message: e.message }; } }

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const out = {};
    switch (url.pathname) {
      case "/env":
        return json({ MODE: env.MODE, API_KEY: env.API_KEY, has: Object.keys(env).filter((k) => !k.startsWith("__")).sort(), resources: env.__rootstock_resources });
      case "/sql": {
        const db = env.DB;
        out.insert = await db.prepare("INSERT INTO notes (title, body) VALUES (?, ?)").bind("a", new Uint8Array([1, 2, 3])).run();
        await db.prepare("INSERT INTO notes (title) VALUES (?)").bind("b").run();
        out.all = await db.prepare("SELECT id, title FROM notes ORDER BY id").all();
        out.first = await db.prepare("SELECT title FROM notes WHERE id = ?").bind(2).first();
        out.firstColumn = await db.prepare("SELECT count(*) AS n FROM notes").first("n");
        out.raw = await db.prepare("SELECT id, title FROM notes ORDER BY id").raw({ columnNames: true });
        out.blob = await db.prepare("SELECT body FROM notes WHERE id = 1").first("body");
        out.blob = out.blob instanceof ArrayBuffer ? Array.from(new Uint8Array(out.blob)) : String(out.blob);
        out.batchError = await error(() => db.batch([db.prepare("INSERT INTO notes (title) VALUES ('c')"), db.prepare("INSERT INTO nope VALUES (1)")]));
        out.afterBatch = await db.prepare("SELECT count(*) AS n FROM notes").first("n");
        out.batch = (await db.batch([db.prepare("INSERT INTO notes (title) VALUES ('d')"), db.prepare("SELECT count(*) AS n FROM notes")]))[1].results;
        out.begin = await error(() => db.prepare("BEGIN TRANSACTION").run());
        out.reserved = await error(() => db.prepare("SELECT * FROM _rootstock_migrations").all());
        out.attach = await error(() => db.exec("ATTACH 'x' AS x"));
        out.two = await error(() => db.prepare("SELECT 1; SELECT 2").all());
        out.undefinedParam = await error(() => db.prepare("SELECT ?").bind(undefined).all());
        out.exec = await db.exec("CREATE TABLE IF NOT EXISTS t2 (x); INSERT INTO t2 VALUES (1); -- done\n");
        out.master = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf%' ORDER BY name").all()).results.map((r) => r.name);
        return json(out);
      }
      case "/sql-quota": {
        const db = env.DB;
        const count = () => db.prepare("SELECT count(*) AS n FROM big").first("n");
        const fill = "INSERT INTO big SELECT randomblob(1000) FROM (WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 100) SELECT i FROM c)";
        if (url.searchParams.get("step") === "create") {
          await db.exec("CREATE TABLE IF NOT EXISTS big (b BLOB)");
          return json(out);
        }
        if (url.searchParams.get("step") === "fill") {
          await db.prepare("DELETE FROM big").run();
          out.query = await error(() => db.prepare(fill).run());
          out.batch = await error(() => db.batch([db.prepare("INSERT INTO big VALUES (1)"), db.prepare(fill)]));
          out.exec = await error(() => db.exec(fill));
          out.afterFill = await count();
          out.small = await error(() => db.prepare("INSERT INTO big VALUES (randomblob(100))").run());
          out.afterSmall = await count();
          return json(out);
        }
        // Over the quota: freeing space works, growing does not.
        out.delete = await error(() => db.prepare("DELETE FROM big").run());
        out.insert = await error(() => db.prepare(fill).run());
        out.afterFree = await count();
        return json(out);
      }
      case "/kv": {
        const kv = env.CACHE;
        await kv.put("greeting", "hello", { metadata: { lang: "en" } });
        await kv.put("n", JSON.stringify({ x: 1 }));
        await kv.put("bin", new Uint8Array([9, 8, 7]));
        await kv.put("big", "x".repeat(3 * 1024 * 1024));
        out.text = await kv.get("greeting");
        out.json = await kv.get("n", "json");
        out.typeObject = await kv.get("n", { type: "json" });
        out.bin = Array.from(new Uint8Array(await kv.get("bin", "arrayBuffer")));
        out.big = (await kv.get("big")).length;
        out.meta = await kv.getWithMetadata("greeting");
        out.missing = await kv.get("nope");
        out.list = (await kv.list({ prefix: "b" })).keys.map((k) => k.name);
        const page = await kv.list({ limit: 2 });
        out.page = { names: page.keys.map((k) => k.name), complete: page.list_complete, more: (await kv.list({ cursor: page.cursor })).keys.map((k) => k.name) };
        await kv.delete("n");
        out.deleted = await kv.get("n");
        out.ttl = await error(() => kv.put("t", "v", { ttlSeconds: 5 }));
        out.emptyKey = await error(() => kv.put("", "v"));
        out.small = await error(() => env.SMALL.put("big", "x".repeat(4096)));
        out.smallOk = await error(() => env.SMALL.put("ok", "x"));
        return json(out);
      }
      case "/blob": {
        const files = env.FILES;
        out.put = await files.put("docs/a.txt", "hello world", { contentType: "text/plain", meta: { by: "test" } });
        await files.put("docs/sub/b.txt", new Blob(["bbb"]));
        await files.put("c.bin", new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.enqueue(new Uint8Array([3])); c.close(); } }));
        const a = await files.get("docs/a.txt");
        out.get = { text: await a.text(), size: a.size, contentType: a.contentType, meta: a.meta };
        out.range = await (await files.get("docs/a.txt", { range: { offset: 6, length: 5 } })).text();
        out.stream = Array.from(new Uint8Array(await (await files.get("c.bin")).arrayBuffer()));
        out.head = (await files.head("docs/sub/b.txt")).size;
        out.missing = await files.get("nope");
        out.list = await files.list({ prefix: "docs/", delimiter: "/" });
        out.list = { objects: out.list.objects.map((o) => o.key), prefixes: out.list.prefixes };
        out.all = (await files.list()).objects.map((o) => o.key);
        out.conditionFails = await files.put("docs/a.txt", "new", { onlyIf: { etagMatches: "nope" } });
        out.createOnly = await files.put("docs/a.txt", "new", { onlyIf: { etagDoesNotMatch: "*" } });
        out.conditionHolds = (await files.put("docs/a.txt", "new", { onlyIf: { etagMatches: out.put.etag } })) !== null;
        out.after = await (await files.get("docs/a.txt")).text();
        const notModified = await files.get("docs/a.txt", { onlyIf: { etagDoesNotMatch: (await files.head("docs/a.txt")).etag } });
        out.notModified = notModified !== null && !("text" in notModified);
        await files.delete(["c.bin", "docs/sub/b.txt"]);
        out.afterDelete = (await files.list()).objects.map((o) => o.key);
        return json(out);
      }
      case "/queue": {
        await env.JOBS.send({ n: 1 });
        await env.JOBS.sendBatch([{ body: { n: 2 } }, { body: { fail: true } }]);
        await env.JOBS.send({ n: 3 }, { dedupKey: "x" });
        await env.JOBS.send({ n: 3 }, { dedupKey: "x" });
        out.notJson = await error(() => env.JOBS.send({ f: 1n }));
        return json(out);
      }
      case "/results":
        return json({
          queue: (await env.CACHE.list({ prefix: "q:" })).keys.map((k) => k.name),
          ticks: await env.CACHE.get("ticks"),
          attempts: await env.CACHE.get("attempts", "json"),
        });
      case "/shared": {
        out.put = await error(() => env.SHARED.put("k", "v"));
        out.get = await env.SHARED.get("k");
        return json(out);
      }
      case "/shared-read":
        return json({ get: await env.SHARED.get("k"), put: await error(() => env.SHARED.put("k", "v")) });
      case "/denied":
        return json({ files: await error(() => env.FILES.put("x", "y")) });
    }
    return json({ error: "no route" }, 404);
  },
  async queue(batch, env) {
    for (const m of batch.messages) {
      if (m.body.fail) {
        const attempts = (await env.CACHE.get("attempts", "json")) ?? [];
        attempts.push(m.attempts);
        await env.CACHE.put("attempts", JSON.stringify(attempts));
        m.retry({ delaySeconds: 0 });
      } else {
        await env.CACHE.put("q:" + m.body.n, "1");
        m.ack();
      }
    }
  },
  async scheduled(event, env) {
    await env.CACHE.put("ticks", String(Number((await env.CACHE.get("ticks")) ?? 0) + 1));
  },
};
`;

const manifest = {
  rootstock: 1,
  id: "com.test.one",
  version: "1.0.0",
  compatibilityDate: "2026-12-01",
  resources: {
    DB: { type: "sql", migrations: "migrations/" },
    CACHE: { type: "kv" },
    SMALL: { type: "kv", quota: "1KiB" },
    FILES: { type: "blob" },
    JOBS: { type: "queue", maxRetries: 1 },
    SHARED: { type: "kv", shared: "acme.crm/contacts", access: "rw" },
  },
  schedules: [{ name: "tick", cron: "* * * * *" }],
  secrets: [{ name: "API_KEY", required: true }],
  vars: { MODE: "test" },
};

const migrations = {
  DB: [
    { name: "0001_init.sql", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body BLOB);" },
    { name: "0002_index.sql", sql: "CREATE INDEX notes_title ON notes (title);" },
  ],
};

let wd: Workerd;
const base = "/acme/com.test.one";
const post = (path: string, body: unknown) => wd.fetch(base + path, { method: "POST", body: JSON.stringify(body) });
const put = (path: string, body: unknown) => wd.fetch(base + path, { method: "PUT", body: JSON.stringify(body) });
const getJson = async (path: string) => (await wd.fetch(base + path)).json() as Promise<any>;

async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (ok(value) || Date.now() > until) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
}

beforeAll(async () => {
  wd = await startWorkerd({
    entry: fixture("harness.ts"),
    replace: [[/\/auth\/index\.js$/, fixture("auth-stub.ts")]],
    vars: { ROOTSTOCK_KEK: KEK, ROOTSTOCK_URL: "http://rootstock.test" },
  });
}, 30_000);

afterAll(async () => {
  await wd?.stop();
});

describe("infra in workerd", () => {
  it("refuses to deploy or load without a required secret, then injects secrets and vars", { timeout: 20_000 }, async () => {
    const refused = await post("/install", { manifest, code: APP, migrations });
    expect(((await refused.json()) as any).error.code).toBe("E_SECRET_MISSING");
    expect((await post("/install", { manifest, code: APP, migrations, skipPrepare: true })).status).toBe(200);
    const missing = await getJson("/app/env");
    expect(missing.error.code).toBe("E_SECRET_MISSING");
    const set = await put("/admin/secrets/API_KEY", { value: "s3cret" });
    const info = (await set.json()) as any;
    expect(info).toMatchObject({ name: "API_KEY", set: true });
    expect(info.fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(await getJson("/admin/secrets"))).not.toContain("s3cret");
    const env = await eventually(() => getJson("/app/env"), (v) => v.API_KEY === "s3cret");
    expect(env.MODE).toBe("test");
    expect(env.API_KEY).toBe("s3cret");
    expect(env.has).toEqual(["API_KEY", "CACHE", "DB", "FILES", "JOBS", "MODE", "SMALL"]);
    expect(env.resources.SHARED.granted).toBe(false);
  });

  it("runs SQL through the D1-shaped binding", async () => {
    const out = await getJson("/app/sql");
    expect(out.insert.meta).toMatchObject({ changes: 1, lastRowId: 1 });
    expect(out.all.results).toEqual([{ id: 1, title: "a" }, { id: 2, title: "b" }]);
    expect(out.first).toEqual({ title: "b" });
    expect(out.firstColumn).toBe(2);
    expect(out.raw).toEqual([["id", "title"], [1, "a"], [2, "b"]]);
    expect(out.blob).toEqual([1, 2, 3]);
    expect(out.batchError).toMatchObject({ name: "RootstockError", code: "E_SQL" });
    expect(out.afterBatch).toBe(2);
    expect(out.batch).toEqual([{ n: 3 }]);
    expect(out.begin.code).toBe("E_SQL_TX_UNSUPPORTED");
    expect(out.reserved.code).toBe("E_SQL");
    expect(out.attach.code).toBe("E_SQL");
    expect(out.two.code).toBe("E_SQL");
    expect(out.undefinedParam.code).toBe("E_REQUEST_INVALID");
    expect(out.exec.count).toBe(2);
    expect(out.master).toEqual(["notes", "t2"]);
  });

  it("checks migrations: edits are refused, failures change nothing, dry runs roll back", async () => {
    const edited = await post("/migrate", { binding: "DB", migrations: [{ ...migrations.DB[0], sql: "CREATE TABLE other (x);" }, migrations.DB[1]] });
    expect(((await edited.json()) as any).error.code).toBe("E_MIGRATION_CHANGED");
    const failing = await post("/migrate", {
      binding: "DB",
      migrations: [...migrations.DB, { name: "0003_ok.sql", sql: "CREATE TABLE three (x);" }, { name: "0004_bad.sql", sql: "CREATE TABL oops;" }],
    });
    const failure = (await failing.json()) as any;
    expect(failure.error.code).toBe("E_MIGRATION_FAILED");
    expect(failure.error.detail.migration).toBe("0004_bad.sql");
    const dry = await post("/migrate", { binding: "DB", migrations: [...migrations.DB, { name: "0003_ok.sql", sql: "CREATE TABLE three (x);" }], dryRun: true });
    expect(await dry.json()).toEqual({ schemaVersion: 3, applied: ["0003_ok.sql"] });
    const again = await post("/migrate", { binding: "DB", migrations: [...migrations.DB, { name: "0003_ok.sql", sql: "CREATE TABLE three (x);" }] });
    expect(await again.json()).toEqual({ schemaVersion: 3, applied: ["0003_ok.sql"] });
    const tx = await post("/migrate", { binding: "DB", migrations: [...migrations.DB, { name: "0003_ok.sql", sql: "CREATE TABLE three (x);" }, { name: "0004.sql", sql: "BEGIN;" }] });
    expect(((await tx.json()) as any).error.code).toBe("E_MIGRATION_FAILED");
    const commented = await post("/migrate", {
      binding: "DB",
      migrations: [
        ...migrations.DB,
        { name: "0003_ok.sql", sql: "CREATE TABLE three (x);" },
        { name: "0004_comments.sql", sql: "-- four\nCREATE TABLE four (x); -- trailing\n/* a block\n   comment */\n" },
        { name: "0005_unterminated.sql", sql: "CREATE TABLE five (x) -- no semicolon" },
        { name: "0006_empty.sql", sql: "-- nothing yet\n" },
      ],
      dryRun: true,
    });
    expect(await commented.json()).toEqual({ schemaVersion: 6, applied: ["0004_comments.sql", "0005_unterminated.sql", "0006_empty.sql"] });
  });

  it("stores KV values, large ones too", async () => {
    const out = await getJson("/app/kv");
    expect(out.text).toBe("hello");
    expect(out.json).toEqual({ x: 1 });
    expect(out.typeObject).toEqual({ x: 1 });
    expect(out.bin).toEqual([9, 8, 7]);
    expect(out.big).toBe(3 * 1024 * 1024);
    expect(out.meta).toEqual({ value: "hello", metadata: { lang: "en" } });
    expect(out.missing).toBeNull();
    expect(out.list).toEqual(["big", "bin"]);
    expect(out.page).toEqual({ names: ["big", "bin"], complete: false, more: ["greeting", "n"] });
    expect(out.deleted).toBeNull();
    expect(out.ttl.code).toBe("E_REQUEST_INVALID");
    expect(out.emptyKey.code).toBe("E_REQUEST_INVALID");
    expect(out.small.code).toBe("E_QUOTA_EXCEEDED");
    expect(out.smallOk).toBeNull();
  });

  it("stores blobs with ranges, conditions and delimiters", async () => {
    const out = await getJson("/app/blob");
    expect(out.put).toMatchObject({ key: "docs/a.txt", size: 11, contentType: "text/plain", meta: { by: "test" } });
    expect(out.get).toEqual({ text: "hello world", size: 11, contentType: "text/plain", meta: { by: "test" } });
    expect(out.range).toBe("world");
    expect(out.stream).toEqual([1, 2, 3]);
    expect(out.head).toBe(3);
    expect(out.missing).toBeNull();
    expect(out.list).toEqual({ objects: ["docs/a.txt"], prefixes: ["docs/sub/"] });
    expect(out.all).toEqual(["c.bin", "docs/a.txt", "docs/sub/b.txt"]);
    expect(out.conditionFails).toBeNull();
    expect(out.createOnly).toBeNull();
    expect(out.conditionHolds).toBe(true);
    expect(out.after).toBe("new");
    expect(out.notModified).toBe(true);
    expect(out.afterDelete).toEqual(["docs/a.txt"]);
  });

  it("delivers queue messages at least once, dedups, and dead-letters after the retries", { timeout: 60_000 }, async () => {
    const sent = await getJson("/app/queue");
    expect(sent.notJson.code).toBe("E_REQUEST_INVALID");
    const results = await eventually(
      () => getJson("/app/results"),
      (v) => v.queue.length === 3 && (v.attempts ?? []).length === 2,
    );
    expect(results.queue).toEqual(["q:1", "q:2", "q:3"]);
    expect(results.attempts).toEqual([1, 2]);
    const queues = await eventually(() => getJson("/admin/queues"), (v) => v.items[0]?.deadLetter === 1);
    expect(queues.items).toEqual([{ binding: "JOBS", backlog: 0, inFlight: 0, deadLetter: 1, maxRetries: 1, deadLetterEnabled: true, maxBatchSize: 10, maxWaitMs: 0, maxConcurrency: 1, alerting: false }]);
    const dead = await getJson("/admin/queues/JOBS/dead-letter");
    expect(dead.items).toHaveLength(1);
    expect(dead.items[0]).toMatchObject({ body: { fail: true }, attempts: 2, error: "retried by the app" });
    const purged = await wd.fetch(base + "/admin/queues/JOBS/dead-letter", { method: "DELETE" });
    expect(await purged.json()).toEqual({ deleted: 1 });
  });

  it("grants shared resources through the grant, and resource decisions without a reload", { timeout: 60_000 }, async () => {
    expect((await getJson("/app/shared")).put).not.toBeNull();
    await post("/grant", [{ resource: "infra:kv:acme.crm/contacts", access: ["r", "w"] }]);
    await eventually(() => getJson("/app/env"), (v) => v.resources.SHARED.granted === true);
    expect(await getJson("/app/shared")).toEqual({ put: null, get: "v" });
    await post("/grant", [{ resource: "infra:kv:acme.crm/contacts", access: ["r"] }]);
    const readOnly = await eventually(() => getJson("/app/shared-read"), (v) => v.put !== null);
    expect(readOnly.get).toBe("v");
    expect(readOnly.put.code).toBe("E_FORBIDDEN");
    await put("/admin/resources", [{ binding: "FILES", granted: true, quota: 4 }]);
    const over = await getJson("/app/denied");
    expect(over.files.code).toBe("E_QUOTA_EXCEEDED");
    const states = (await getJson("/admin/resources")).items;
    expect(states.find((s: any) => s.binding === "FILES")).toMatchObject({ granted: true, quota: 4, decided: true });
    expect(states.find((s: any) => s.binding === "SHARED")).toMatchObject({ shared: "infra:kv:acme.crm/contacts", access: "r", granted: true });
    await put("/admin/resources", [{ binding: "FILES", granted: false, reason: "no files" }]);
    const denied = await eventually(() => getJson("/app/denied"), (v) => v.files?.code === "E_FORBIDDEN");
    expect(denied.files.code).toBe("E_FORBIDDEN");
    await put("/admin/resources", []);
  });

  it("enforces SQL quotas as a hard limit and lets an app free space over its quota", { timeout: 20_000 }, async () => {
    await getJson("/app/sql-quota?step=create");
    const bytes = (await getJson("/admin/usage")).resources.DB.bytes as number;
    await put("/admin/resources", [{ binding: "DB", granted: true, quota: bytes + 16 * 1024 }]);
    const filled = await eventually(() => getJson("/app/sql-quota?step=fill"), (v) => v.query !== null);
    expect(filled.query.code).toBe("E_QUOTA_EXCEEDED");
    expect(filled.batch.code).toBe("E_QUOTA_EXCEEDED");
    expect(filled.exec.code).toBe("E_QUOTA_EXCEEDED");
    expect(filled.afterFill).toBe(0);
    expect(filled.small).toBeNull();
    expect(filled.afterSmall).toBe(1);
    expect((await getJson("/admin/usage")).resources.DB.bytes).toBeLessThanOrEqual(bytes + 16 * 1024);
    await put("/admin/resources", [{ binding: "DB", granted: true, quota: 1024 }]);
    const freed = await eventually(() => getJson("/app/sql-quota?step=free"), (v) => v.insert !== null);
    expect(freed.delete).toBeNull();
    expect(freed.insert.code).toBe("E_QUOTA_EXCEEDED");
    expect(freed.afterFree).toBe(0);
    await put("/admin/resources", []);
  });

  it("reports usage and exports the app's data as a ZIP", async () => {
    const usage = await getJson("/admin/usage");
    // Four undecided storage resources share the default 100 MiB; SMALL asked for less.
    expect(usage.resources.DB).toMatchObject({ type: "sql", quota: Math.floor((100 * 1024 * 1024) / 4) });
    expect(usage.resources.SMALL).toMatchObject({ type: "kv", quota: 1024 });
    expect(usage.resources.DB.bytes).toBeGreaterThan(0);
    expect(usage.resources.FILES).toMatchObject({ type: "blob", objects: 1, bytes: 3 });
    expect(usage.resources.JOBS).toEqual({ type: "queue", backlog: 0 });
    const response = await wd.fetch(base + "/admin/export");
    expect(response.headers.get("content-type")).toBe("application/zip");
    const zip = new Uint8Array(await response.arrayBuffer());
    const text = new TextDecoder("latin1").decode(zip);
    for (const name of ["rootstock-export.json", "sql/DB.sql", "kv/CACHE.jsonl", "blob/FILES/index.jsonl", "blob/FILES/files/0"]) {
      expect(text).toContain(name);
    }
    expect(text).toContain("INSERT INTO \"notes\" VALUES (1, 'a', X'010203');");
    expect(text).not.toContain("s3cret");
    expect(zip[zip.length - 22]).toBe(0x50);
  });

  it("keeps data across a restart", async () => {
    await wd.restart();
    const all = { DB: [...migrations.DB, { name: "0003_ok.sql", sql: "CREATE TABLE three (x);" }] };
    expect((await post("/install", { manifest, code: APP, migrations: all })).status).toBe(200);
    const out = await getJson("/app/results");
    expect(out.queue).toEqual(["q:1", "q:2", "q:3"]);
    const schedules = (await getJson("/admin/schedules")).items;
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({ name: "tick", cron: "* * * * *", timezone: "UTC", running: false });
  }, 30_000);

  it("runs schedules from the alarm", async () => {
    const ticks = await eventually(() => getJson("/app/results"), (v) => Number(v.ticks) >= 1, 70_000);
    expect(Number(ticks.ticks)).toBeGreaterThanOrEqual(1);
    const schedules = (await getJson("/admin/schedules")).items;
    expect(schedules[0].lastStatus).toBe("ok");
  }, 80_000);

  it("stops schedules and deliveries on uninstall", async () => {
    await post("/uninstall", {});
    const schedules = (await getJson("/admin/schedules")).items;
    expect(schedules[0].running).toBe(false);
  });
});
