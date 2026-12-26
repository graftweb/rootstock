import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createAdminClient, createOperatorClient, generateSigningKey, signAdminJwt } from "@graftweb/rootstock-host";
import { backup } from "../src/backup.js";
import { deploy } from "../src/deploy.js";
import { superviseWorkerd, type SupervisedWorkerd } from "../src/serve.js";

/*
 * A backup of a running workerd's data directory, while the app keeps writing, then a second
 * workerd started on the backup. Needs the server built (npm run build), as rootstock serve does.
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

const runs: SupervisedWorkerd[] = [];
let dir: string | undefined;
afterAll(async () => {
  for (const r of runs) await r.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function start(dataDir: string): Promise<{ url: string; operatorKey: string }> {
  const port = await freePort();
  const url = "http://127.0.0.1:" + port;
  const run = await superviseWorkerd({ port, host: "127.0.0.1", dataDir, url, adminKeys: "t1:key1", quiet: true, watchdog: false });
  runs.push(run);
  return { url, operatorKey: run.operatorKey };
}

describe.skipIf(!built)("backup with workerd", () => {
  it("copies a running data directory that another workerd then serves", { timeout: 60_000 }, async () => {
    dir = await mkdtemp(join(tmpdir(), "rootstock-backup-"));
    const { url, operatorKey } = await start(join(dir, "data"));
    // The host calls its apps with admin JWTs (a static admin key opens /v1 only); the copy keeps the registration.
    const { key, publicJwk } = await generateSigningKey("EdDSA");
    await createOperatorClient({ url, operatorKey }).putTenant("t1", { issuer: "https://host.test/t1", jwks: { keys: [publicJwk] } });
    const source = join(dir, "app");
    await mkdir(join(source, "server"), { recursive: true });
    await mkdir(join(source, "migrations"), { recursive: true });
    await writeFile(
      join(source, "rootstock.json"),
      JSON.stringify({
        rootstock: 1,
        id: "com.test.notes",
        version: "1.0.0",
        compatibilityDate: "2026-12-01",
        resources: { DB: { type: "sql" }, KV: { type: "kv" }, FILES: { type: "blob" } },
        secrets: [{ name: "TOKEN" }],
      }),
    );
    await writeFile(join(source, "migrations/0001_init.sql"), "CREATE TABLE notes (n INTEGER PRIMARY KEY);\n");
    await writeFile(
      join(source, "server/index.js"),
      `export default { async fetch(request, env) {
        const n = new URL(request.url).searchParams.get("n");
        if (n) {
          await env.DB.prepare("INSERT INTO notes (n) VALUES (?)").bind(Number(n)).run();
          await env.KV.put("k" + n, n);
          await env.FILES.put("f" + n, "file " + n);
          return new Response("ok");
        }
        const notes = (await env.DB.prepare("SELECT n FROM notes ORDER BY n").all()).results.map((r) => r.n);
        const missing = [];
        for (const m of notes) if ((await env.FILES.head("f" + m)) && !(await env.FILES.get("f" + m))) missing.push(m);
        const file = await env.FILES.get("f1");
        return Response.json({ notes, missing, kv: await env.KV.get("k1"), file: file && (await file.text()), token: env.TOKEN });
      } };\n`,
    );
    const admin = createAdminClient({ url, tenantId: "t1", apiKey: "key1" });
    await admin.putSecret("com.test.notes", "TOKEN", "sealed-with-the-kek");
    await deploy({ url, key: "key1", source });
    const call = async (base: string, path: string) =>
      fetch(base + "/t1/com.test.notes" + path, { headers: { authorization: "Bearer " + (await signAdminJwt(key, { tenantId: "t1", url: base })) } });
    for (let n = 1; n <= 20; n++) expect(await (await call(url, "/?n=" + n)).text()).toBe("ok");

    // Writes go on while the backup runs.
    let writing = true;
    let n = 100;
    const writer = (async () => {
      while (writing) await (await call(url, "/?n=" + n++)).text();
    })();
    const r = await backup({ dataDir: join(dir, "data"), out: join(dir, "copy") });
    writing = false;
    await writer;
    expect(r.databases).toBeGreaterThan(3);
    expect(r.blobs).toBeGreaterThanOrEqual(20);
    expect(await readFile(join(dir, "copy", "kek"), "utf8")).toBe(await readFile(join(dir, "data", "kek"), "utf8"));
    await expect(backup({ dataDir: join(dir, "data"), out: join(dir, "copy") })).rejects.toThrow(/not empty/);

    const { url: copy } = await start(join(dir, "copy"));
    const res = await call(copy, "/");
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as { notes: number[]; missing: number[]; kv: string; file: string; token: string };
    expect(body.notes.slice(0, 20)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(body).toMatchObject({ kv: "1", file: "file 1", token: "sealed-with-the-kek" });
    // Every blob the copied metadata lists has its content in the copy.
    expect(body.missing).toEqual([]);
    // The copy is a working data directory.
    expect(await (await call(copy, "/?n=100000")).text()).toBe("ok");
  });
});
