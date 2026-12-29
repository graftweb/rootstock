import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BlobStore, KvStore, Queue, RootstockManifest, SqlDatabase } from "@graftweb/rootstock-protocol";
import { defineWorker, requireUser, router } from "../src/index.js";
import { createTestEnv, type TestEnv } from "../src/testing.js";

interface Env {
  DB: SqlDatabase;
  CACHE: KvStore;
  FILES: BlobStore;
  JOBS: Queue<{ noteId: number }>;
  MODE: string;
  API_KEY: string;
}

const manifest: RootstockManifest = {
  rootstock: 1,
  id: "com.test.notes",
  version: "1.2.3",
  compatibilityDate: "2026-12-01",
  resources: { DB: { type: "sql" }, CACHE: { type: "kv" }, FILES: { type: "blob" }, JOBS: { type: "queue" } },
  schedules: [{ name: "digest", cron: "0 8 * * *" }],
  secrets: [{ name: "API_KEY", required: true }],
  vars: { MODE: "test" },
};

const notes = router<Env>()
  .get("/notes", "notes.read", async (_r, env, ctx) => Response.json((await env.DB.prepare("SELECT id, text FROM notes WHERE user_id = ?").bind(requireUser(ctx)).all()).results))
  .post("/notes", "notes.write", async (request, env, ctx) => {
    const { text } = (await request.json()) as { text: string };
    const row = await env.DB.prepare("INSERT INTO notes (user_id, text) VALUES (?, ?) RETURNING id").bind(requireUser(ctx), text).first<{ id: number }>();
    await env.JOBS.send({ noteId: row!.id });
    ctx.waitUntil(env.CACHE.put("last", text));
    return Response.json(row, { status: 201 });
  });

const seen: string[] = [];
const worker = defineWorker<Env>({
  fetch: notes.fetch,
  async queue(batch, env, ctx) {
    for (const m of batch.messages) {
      seen.push(ctx.principal.kind + ":" + JSON.stringify(m.body) + "#" + m.attempts);
      if ((m.body as { noteId: number }).noteId === 2 && m.attempts === 1) m.retry();
      else m.ack();
    }
  },
  async scheduled(event, env, ctx) {
    await env.CACHE.put("digest", event.name + " by " + ctx.principal.appId + " " + env.MODE + " " + env.API_KEY);
  },
});

let t: TestEnv<Env> | undefined;
afterEach(() => t?.close());

describe("createTestEnv", () => {
  it("runs a worker on in-memory bindings with test principals", async () => {
    t = await createTestEnv<Env>({ manifest, migrations: { DB: ["CREATE TABLE notes (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, text TEXT NOT NULL); -- done\n"] }, secrets: { API_KEY: "k" } });
    const post = (text: string, principal = {}) => t!.fetch(worker, "/notes", { method: "POST", body: JSON.stringify({ text }), principal });
    expect((await post("one")).status).toBe(201);
    expect((await post("two", { userId: "u2" })).status).toBe(201);
    expect(await t.env.CACHE.get("last")).toBe("two");
    expect(await (await t.fetch(worker, "/notes")).json()).toEqual([{ id: 1, text: "one" }]);
    expect((await t.fetch(worker, "/notes", { principal: { scopes: ["notes.write"] } })).status).toBe(403);
    expect((await t.fetch(worker, "/notes", { principal: "anonymous" })).status).toBe(403);

    expect(t.queues.JOBS!.pending.map((m) => m.body)).toEqual([{ noteId: 1 }, { noteId: 2 }]);
    expect(await t.deliver(worker, "JOBS")).toEqual({ acked: [expect.any(String)], retried: [expect.any(String)] });
    expect(await t.deliver(worker, "JOBS")).toMatchObject({ acked: [expect.any(String)], retried: [] });
    expect(seen).toEqual(['app:{"noteId":1}#1', 'app:{"noteId":2}#1', 'app:{"noteId":2}#2']);
    expect(t.queues.JOBS!.pending).toEqual([]);

    await t.scheduled(worker, "digest");
    expect(await t.env.CACHE.get("digest")).toBe("digest by com.test.notes test k");
    expect(t.env.RS).toMatchObject({ tenantId: "test", appId: "com.test.notes", deployment: { version: "1.2.3" }, resources: { DB: { granted: true } } });
  });

  it("reads rootstock.json and migrations from a directory, and refuses a missing required secret", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rootstock-testing-"));
    await mkdir(join(dir, "migrations"));
    await writeFile(join(dir, "rootstock.json"), JSON.stringify(manifest));
    await writeFile(join(dir, "migrations/0001_init.sql"), "CREATE TABLE notes (id INTEGER PRIMARY KEY, user_id TEXT, text TEXT);");
    await writeFile(join(dir, "migrations/0002_tags.sql"), "ALTER TABLE notes ADD COLUMN tag TEXT;");
    await writeFile(join(dir, "migrations/notes.txt"), "not a migration");
    await expect(createTestEnv({ dir })).rejects.toMatchObject({ code: "E_SECRET_MISSING" });
    t = await createTestEnv<Env>({ dir, secrets: { API_KEY: "k" } });
    expect(await t.env.DB.prepare("SELECT name FROM pragma_table_info('notes') ORDER BY cid").raw()).toEqual([["id"], ["user_id"], ["text"], ["tag"]]);
  });

  it("follows the SQL binding's rules", async () => {
    t = await createTestEnv<Env>({ manifest, migrations: { DB: ["CREATE TABLE kv (k TEXT PRIMARY KEY, v BLOB)"] }, secrets: { API_KEY: "k" } });
    const db = t.env.DB;
    const r = await db.prepare("INSERT INTO kv VALUES (?, ?)").bind("a", new Uint8Array([1, 2])).run();
    expect(r.meta).toMatchObject({ changes: 1, lastRowId: 1 });
    expect(new Uint8Array((await db.prepare("SELECT v FROM kv").first<ArrayBuffer>("v"))!)).toEqual(new Uint8Array([1, 2]));
    expect((await db.prepare("SELECT k FROM kv").all()).meta.changes).toBe(0);
    expect(await db.prepare("SELECT k, v IS NULL AS n FROM kv").raw({ columnNames: true })).toEqual([["k", "n"], ["a", 0]]);
    await expect(db.prepare("BEGIN").run()).rejects.toMatchObject({ code: "E_SQL_TX_UNSUPPORTED" });
    await expect(db.prepare("SELECT 1; SELECT 2").all()).rejects.toMatchObject({ code: "E_SQL" });
    await expect(db.prepare("SELECT * FROM nope").all()).rejects.toMatchObject({ code: "E_SQL" });
    await expect(db.prepare("SELECT ?").bind(undefined as never).all()).rejects.toMatchObject({ code: "E_REQUEST_INVALID" });
    await expect(db.batch([db.prepare("INSERT INTO kv (k) VALUES ('b')"), db.prepare("INSERT INTO kv (k) VALUES ('a')")])).rejects.toMatchObject({ code: "E_SQL" });
    expect(await db.prepare("SELECT count(*) AS n FROM kv").first("n")).toBe(1);
    expect(await db.exec("INSERT INTO kv (k) VALUES ('c'); INSERT INTO kv (k) VALUES ('d');")).toMatchObject({ count: 2 });
    // A batch whose expectation is not met rolls back, as on the platform.
    await db.exec("CREATE TABLE stock (id TEXT PRIMARY KEY, qty INTEGER NOT NULL); INSERT INTO stock VALUES ('a', 2)");
    const take = (n: number) => db.batch([db.prepare("UPDATE stock SET qty = qty - ? WHERE id = 'a' AND qty >= ?").bind(n, n), db.prepare("INSERT INTO kv (k) VALUES (?)").bind("took-" + n)], { expect: [{ index: 0, changes: 1 }] });
    await expect(take(3)).rejects.toMatchObject({ code: "E_SQL", detail: { failedExpectation: { index: 0, changes: 1, actual: 0 }, index: 0 } });
    expect(await db.prepare("SELECT count(*) AS n FROM kv WHERE k = 'took-3'").first("n")).toBe(0);
    await take(2);
    expect(await db.prepare("SELECT qty FROM stock").first("qty")).toBe(0);
    await expect(db.batch([db.prepare("SELECT 1")], { expect: [{ index: 1, rows: 1 }] })).rejects.toMatchObject({ code: "E_REQUEST_INVALID" });
    expect((await db.batch([db.prepare("SELECT 1 AS one UNION SELECT 2")], { expect: [{ index: 0, rows: { min: 2, max: 2 } }] }))[0]!.results).toHaveLength(2);
    // A budget stops a statement past it, without its writes; here it counts the rows returned.
    const small = db.withBudget({ rowsRead: 5 });
    await expect(small.prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c").all()).rejects.toMatchObject({
      code: "E_SQL_BUDGET_EXCEEDED",
      detail: { budget: { rowsRead: 5 }, rowsRead: 6 },
    });
    expect(await small.prepare("SELECT k FROM kv").raw()).toHaveLength(4);
    await expect(small.prepare("INSERT INTO kv (k) WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 9) SELECT 'n' || x FROM c RETURNING k").all()).rejects.toMatchObject({ code: "E_SQL_BUDGET_EXCEEDED" });
    await expect(small.batch([small.prepare("INSERT INTO kv (k) VALUES ('e')"), small.prepare("SELECT x FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c)")])).rejects.toMatchObject({
      code: "E_SQL_BUDGET_EXCEEDED",
      detail: { index: 1 },
    });
    expect(await db.prepare("SELECT count(*) AS n FROM kv").first("n")).toBe(4);
    expect(() => db.withBudget({ rowsRead: 0 })).toThrow(expect.objectContaining({ code: "E_REQUEST_INVALID" }));
    // The virtual table modules of the platform: fts5 and rtree; others are not authorized there, nor here.
    await db.exec("CREATE VIRTUAL TABLE docs USING fts5(body, tokenize = 'trigram'); CREATE VIRTUAL TABLE boxes USING rtree(id, a, b)");
    await db.prepare("INSERT INTO docs (body) VALUES (?)").bind("中文全文检索").run();
    expect(await db.prepare("SELECT count(*) AS n FROM docs WHERE docs MATCH ?").bind("全文检").first("n")).toBe(1);
    for (const m of ["fts4(body)", "fts3(body)", "geopoly(a)"]) await expect(db.exec("CREATE VIRTUAL TABLE other USING " + m)).rejects.toMatchObject({ code: "E_SQL" });
  });

  it("builds a readFrom binding from the given SQL, and keeps it read-only", async () => {
    const reader: RootstockManifest = { ...manifest, secrets: [], resources: { ORDERS: { type: "sql", readFrom: { app: "com.test.orders", binding: "DB" } } } };
    const r = await createTestEnv<{ ORDERS: SqlDatabase }>({ manifest: reader, migrations: { ORDERS: ["CREATE TABLE api_orders (id INTEGER PRIMARY KEY)", "INSERT INTO api_orders VALUES (1)"] } });
    t = r as unknown as TestEnv<Env>;
    const db = r.env.ORDERS;
    expect(await db.prepare("SELECT id FROM api_orders").raw()).toEqual([[1]]);
    await expect(db.prepare("INSERT INTO api_orders VALUES (2)").run()).rejects.toMatchObject({ code: "E_FORBIDDEN" });
    await expect(db.batch([db.prepare("SELECT 1"), db.prepare("DELETE FROM api_orders")])).rejects.toMatchObject({ code: "E_FORBIDDEN", detail: { index: 1 } });
    await expect(db.exec("CREATE TABLE x (y)")).rejects.toMatchObject({ code: "E_FORBIDDEN" });
    expect(await db.prepare("SELECT count(*) AS n FROM api_orders").first("n")).toBe(1);
  });

  it("keeps KV and blobs in memory with their options", async () => {
    let now = 1_000_000;
    t = await createTestEnv<Env>({ manifest, migrations: {}, secrets: { API_KEY: "k" }, now: () => now });
    const kv = t.env.CACHE;
    await kv.put("a", JSON.stringify({ x: 1 }), { metadata: { m: 1 }, ttlSeconds: 60 });
    await kv.put("b", new TextEncoder().encode("bin").buffer);
    expect(await kv.get("a", "json")).toEqual({ x: 1 });
    expect(await kv.getWithMetadata("a")).toEqual({ value: '{"x":1}', metadata: { m: 1 } });
    expect(new TextDecoder().decode((await kv.get("b", "arrayBuffer"))!)).toBe("bin");
    expect((await kv.list({ limit: 1 })).keys.map((k) => k.name)).toEqual(["a"]);
    expect((await kv.list({ cursor: "a" })).keys.map((k) => k.name)).toEqual(["b"]);
    await expect(kv.put("c", "x", { ttlSeconds: 5 })).rejects.toMatchObject({ code: "E_REQUEST_INVALID" });
    now += 61_000;
    expect(await kv.get("a")).toBeNull();

    const files = t.env.FILES;
    const put = await files.put("docs/a.txt", "hello world", { contentType: "text/plain" });
    await files.put("docs/sub/b.txt", "b");
    await files.put("top.txt", "t");
    expect(await (await files.get("docs/a.txt", { range: { offset: 6 } }))!.text()).toBe("world");
    expect(await files.put("docs/a.txt", "x", { onlyIf: { etagMatches: "nope" } })).toBeNull();
    expect(await files.get("docs/a.txt", { onlyIf: { etagDoesNotMatch: put!.etag } })).toBeNull();
    expect(await files.list({ prefix: "docs/", delimiter: "/" })).toMatchObject({ objects: [{ key: "docs/a.txt", size: 11, contentType: "text/plain" }], prefixes: ["docs/sub/"] });
    await files.delete(["top.txt"]);
    expect(await files.head("top.txt")).toBeNull();
  });

  it("calls stand-ins for other apps and the host", async () => {
    t = await createTestEnv<Env>({
      manifest,
      migrations: {},
      secrets: { API_KEY: "k" },
      apps: { "com.test.mail": async (request, o) => Response.json({ path: new URL(request.url).pathname, ...o }) },
    });
    expect(await (await t.env.RS.app("com.test.mail").fetch("/send", { method: "POST" })).json()).toEqual({ path: "/send" });
    expect(await (await t.env.RS.asUser("u9").app("com.test.mail", { as: "app" }).fetch("/x")).json()).toEqual({ path: "/x", userId: "u9", as: "app" });
    await expect(t.env.RS.host().fetch("/profile")).rejects.toMatchObject({ code: "E_NOT_FOUND" });
  });

  it("keeps what the worker audits, checked as the platform checks it", async () => {
    t = await createTestEnv<Env>({ manifest, migrations: {}, secrets: { API_KEY: "k" } });
    await t.env.RS.audit({ action: "invoice.approve", target: "INV-7", detail: { amount: 120 } });
    expect(t.audits).toEqual([{ action: "invoice.approve", target: "INV-7", detail: { amount: 120 } }]);
    await expect(t.env.RS.audit({ action: "no spaces" })).rejects.toMatchObject({ code: "E_REQUEST_INVALID" });
    await expect(t.env.RS.audit({ action: "x", detail: { text: "y".repeat(5000) } })).rejects.toMatchObject({ code: "E_REQUEST_INVALID", detail: { limit: 4096 } });
    expect(t.audits).toHaveLength(1);
  });
});
