import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createAdminClient, createOperatorClient, generateSigningKey, signAdminJwt } from "@graftweb/rootstock-host";
import { importData, runData } from "../src/data.js";
import { deploy } from "../src/deploy.js";
import { superviseWorkerd, type SupervisedWorkerd } from "../src/serve.js";

/*
 * Export an app's data, import it into another app and into the same app after an uninstall, on a
 * real workerd. Needs the server built (npm run build), as rootstock serve does.
 */

const built = existsSync(fileURLToPath(new URL("../../server/dist/worker.js", import.meta.url)));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

let run: SupervisedWorkerd | undefined;
let dir: string | undefined;
afterAll(async () => {
  await run?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

const WORKER = `export default { async fetch(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/seed") {
    const n = Number(url.searchParams.get("n") ?? 3);
    for (let i = 1; i <= n; i++) {
      await env.DB.prepare("INSERT INTO notes (id, body, data) VALUES (?, ?, ?)").bind(i, "line one; it's\\nline two " + i, new Uint8Array([0, 255, i]).buffer).run();
    }
    await env.KV.put("plain", "v1", { metadata: { m: 1 } });
    await env.KV.put("expiring", "v2", { ttlSeconds: 3600 });
    await env.FILES.put("docs/a.txt", "hello", { contentType: "text/plain", meta: { by: "test" } });
    await env.FILES.put("big.bin", new Uint8Array(3 * 1024 * 1024).fill(7));
    return new Response("ok");
  }
  if (url.pathname === "/extra") {
    await env.DB.prepare("INSERT INTO notes (id, body) VALUES (999, 'after the export')").run();
    return new Response("ok");
  }
  const notes = (await env.DB.prepare("SELECT id, body, hex(data) AS data, audit FROM notes ORDER BY id").all()).results;
  const logged = (await env.DB.prepare("SELECT count(*) AS n FROM log").first()).n;
  const tables = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') AND substr(name, 1, 4) != '_cf_' ORDER BY name").all()).results.map((r) => r.name);
  const kv = await env.KV.list();
  const meta = await env.KV.getWithMetadata("plain");
  const a = await env.FILES.get("docs/a.txt");
  const big = await env.FILES.get("big.bin");
  const bytes = big ? new Uint8Array(await big.arrayBuffer()) : new Uint8Array();
  return Response.json({
    notes, tables, logged,
    kv: kv.keys.map((k) => ({ name: k.name, expires: k.expiration !== undefined })),
    meta: meta.metadata,
    a: a && { text: await a.text(), contentType: a.httpMetadata?.contentType ?? a.contentType, meta: a.meta ?? a.customMetadata },
    big: { size: bytes.length, ok: bytes.every((b) => b === 7) },
  });
} };\n`;

async function app(root: string, id: string, migrations: Record<string, string>): Promise<string> {
  const source = join(root, id);
  await mkdir(join(source, "server"), { recursive: true });
  await mkdir(join(source, "migrations"), { recursive: true });
  await writeFile(
    join(source, "rootstock.json"),
    JSON.stringify({ rootstock: 1, id, version: "1.0.0", compatibilityDate: "2026-12-01", resources: { DB: { type: "sql" }, KV: { type: "kv" }, FILES: { type: "blob" }, JOBS: { type: "queue" } }, secrets: [{ name: "TOKEN" }] }),
  );
  for (const [name, sql] of Object.entries(migrations)) await writeFile(join(source, "migrations", name), sql);
  await writeFile(join(source, "server/index.js"), WORKER);
  return source;
}

const M1 = {
  "0001_init.sql":
    "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, data BLOB, audit INTEGER NOT NULL DEFAULT 0);\n" +
    "CREATE TABLE log (note INTEGER);\n" +
    "CREATE INDEX log_note ON log (note);\n" +
    // Importing the rows must not fire this again: the export puts triggers after the rows.
    "CREATE TRIGGER notes_audit AFTER INSERT ON notes BEGIN UPDATE notes SET audit = CASE WHEN NEW.id > 100 THEN 2 ELSE 1 END WHERE id = NEW.id; INSERT INTO log VALUES (NEW.id); END;\n",
};
const M2 = { ...M1, "0002_more.sql": "CREATE TABLE more (x INTEGER);\n" };

describe.skipIf(!built)("export and import with workerd", () => {
  it("moves an app's data to another app and back into the same app", { timeout: 90_000 }, async () => {
    dir = await mkdtemp(join(tmpdir(), "rootstock-data-"));
    const port = await freePort();
    const url = "http://127.0.0.1:" + port;
    run = await superviseWorkerd({ port, host: "127.0.0.1", dataDir: join(dir, "data"), url, adminKeys: "t1:key1", quiet: true, watchdog: false });
    const admin = createAdminClient({ url, tenantId: "t1", apiKey: "key1" });
    // The host calls its apps with admin JWTs (a static admin key opens /v1 only).
    const { key, publicJwk } = await generateSigningKey("EdDSA");
    await createOperatorClient({ url, operatorKey: run.operatorKey }).putTenant("t1", { issuer: "https://host.test/t1", jwks: { keys: [publicJwk] } });
    const call = async (id: string, path: string) => fetch(url + "/t1/" + id + path, { headers: { authorization: "Bearer " + (await signAdminJwt(key, { tenantId: "t1", url })) } });
    const read = async (id: string) => {
      const res = await call(id, "/");
      expect(res.status, await res.clone().text()).toBe(200);
      return res.json();
    };

    await deploy({ url, key: "key1", source: await app(dir, "com.test.data", M1) });
    expect(await (await call("com.test.data", "/seed?n=40")).text()).toBe("ok");
    const original = await read("com.test.data");
    expect(original.notes).toHaveLength(40);
    expect(original.tables).toEqual(["log", "notes", "notes_audit"]);
    expect(original.logged).toBe(40);

    const file = join(dir, "data.rsdata.zip");
    expect(await runData("export", ["--url", url, "--key", "key1", "--app", "com.test.data", "--out", file, "--json"])).toBe(0);

    // Into another app, in small requests; its package has one more migration than the export.
    const lines: string[] = [];
    const report = await importData(admin, "com.test.copy", file, (l) => lines.push(l), 2048);
    expect(report).toMatchObject({ from: "com.test.data", sql: { DB: 2 + 40 + 40 + 2 }, kv: { KV: 2 }, blob: { FILES: 2 }, secrets: [] });
    expect(lines).toHaveLength(3);
    await deploy({ url, key: "key1", source: await app(dir, "com.test.copy", M2) });
    const copy = await read("com.test.copy");
    expect({ ...copy, tables: undefined }).toEqual({ ...original, tables: undefined });
    expect(copy.tables).toEqual(["log", "more", "notes", "notes_audit"]);
    expect(copy.kv).toEqual([{ name: "expiring", expires: true }, { name: "plain", expires: false }]);
    expect(copy.a).toMatchObject({ text: "hello", contentType: "text/plain", meta: { by: "test" } });
    expect(copy.big).toEqual({ size: 3 * 1024 * 1024, ok: true });

    // Into the same app: only once it is uninstalled, and nothing deploys meanwhile.
    expect(await (await call("com.test.data", "/extra")).text()).toBe("ok");
    await expect(importData(admin, "com.test.data", file)).rejects.toMatchObject({ code: "E_CONFLICT" });
    await admin.uninstall("com.test.data");
    const begun = await admin.importBegin("com.test.data", { format: 1, tenantId: "t1", appId: "com.test.data", exportedAt: 0, resources: [{ type: "kv", binding: "KV" }], secrets: [] });
    expect(begun.resources).toEqual([{ type: "kv", binding: "KV" }]);
    await expect(deploy({ url, key: "key1", source: join(dir, "com.test.data") })).rejects.toMatchObject({ code: "E_CONFLICT" });
    await expect(admin.importSql("com.test.data", "OTHER", "SELECT 1;")).rejects.toMatchObject({ code: "E_INVALID_REQUEST" });
    await admin.importFinish("com.test.data");
    await expect(admin.importSql("com.test.data", "DB", "SELECT 1;")).rejects.toMatchObject({ code: "E_CONFLICT" });
    await importData(admin, "com.test.data", file);
    await deploy({ url, key: "key1", source: join(dir, "com.test.data") });
    expect(await read("com.test.data")).toEqual(original);
  });
});
