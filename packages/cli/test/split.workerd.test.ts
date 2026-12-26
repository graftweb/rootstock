import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createAdminClient, createOperatorClient, createTokenClient, generateSigningKey, importSigningKey } from "@graftweb/rootstock-host";
import { deploy } from "../src/deploy.js";
import { superviseWorkerd, type SupervisedWorkerd } from "../src/serve.js";
import type { WatchdogEvent } from "../src/watchdog.js";

/*
 * rootstock serve split into processes, with a real workerd: an app that holds up a worker process
 * or the SQL process stops only that process; the others go on serving other tenants, and the
 * watchdog restarts the stuck one and blames the app. Needs the server built (npm run build).
 */

const built = existsSync(fileURLToPath(new URL("../../server/dist/worker.js", import.meta.url)));

const canListen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });

/**
 * The first of n free consecutive ports, below the systems' ephemeral ranges (Linux from 32768, macOS from 49152):
 * where one hands out ports in order (macOS), another test asking for a free port would likely get the one after ours.
 */
async function freePorts(n: number): Promise<number> {
  for (;;) {
    const first = 20_000 + Math.floor(Math.random() * (32_768 - 20_000 - n));
    let ok = true;
    for (let i = 0; i < n && ok; i++) ok = await canListen(first + i);
    if (ok) return first;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, fn: () => boolean, ms = 8000) => {
  for (let waited = 0; waited < ms && !fn(); waited += 100) await sleep(100);
  expect(fn(), what).toBe(true);
};
const answers = (url: string, ms = 500) => fetch(url, { signal: AbortSignal.timeout(ms) }).then((r) => r.ok, () => false);

// The app of t1 that holds up a process: a busy loop (worker) or a query that never ends (sql).
const STUCK_APP = [
  "export default { async fetch(request, env) {",
  "  const path = new URL(request.url).pathname;",
  "  if (path === '/public/spin') { for (;;) {} }",
  "  if (path === '/public/hang') return Response.json(await env.DB.prepare('WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT count(*) AS n FROM c').first('n'));",
  "  return new Response('ok');",
  "} };",
].join("\n");
// The app of t2: SQL and KV.
const DATA_APP = [
  "export default { async fetch(request, env) {",
  "  const path = new URL(request.url).pathname;",
  "  if (path === '/public/kv') { await env.CACHE.put('k', 'v'); return new Response(await env.CACHE.get('k')); }",
  "  if (path !== '/public/data') return new Response('ok');",
  "  await env.DB.prepare(\"INSERT INTO hits (at) VALUES (1)\").run();",
  "  await env.CACHE.put('k', 'v');",
  "  return Response.json({ hits: await env.DB.prepare('SELECT count(*) AS n FROM hits').first('n'), kv: await env.CACHE.get('k') });",
  "} };",
].join("\n");

async function app(dir: string, id: string, code: string): Promise<string> {
  const source = join(dir, id);
  await mkdir(join(source, "server"), { recursive: true });
  await mkdir(join(source, "migrations"), { recursive: true });
  const manifest = { rootstock: 1, id, version: "1.0.0", compatibilityDate: "2026-12-01", resources: { DB: { type: "sql", migrations: "migrations/" }, CACHE: { type: "kv" } }, auth: { public: ["/public/"], scopes: { "data.read": { principals: ["user"] } } } };
  await writeFile(join(source, "rootstock.json"), JSON.stringify(manifest));
  await writeFile(join(source, "migrations/0001_init.sql"), "CREATE TABLE hits (at INTEGER);\n");
  await writeFile(join(source, "server/index.js"), code + "\n");
  return source;
}

/** Tenants t1 (the stuck app) and t2 (the data app), deployed and granted through the gateway at url. */
async function setUp(dir: string, url: string, operatorKey: string) {
  const operator = createOperatorClient({ url, operatorKey });
  const keys = await generateSigningKey("EdDSA");
  for (const t of ["t1", "t2"]) await operator.putTenant(t, { issuer: "https://" + t + ".host.test", jwks: { keys: [keys.publicJwk] } });
  const admins: Record<string, ReturnType<typeof createAdminClient>> = {};
  for (const [tenant, id, code] of [["t1", "com.test.stuck", STUCK_APP], ["t2", "com.test.data", DATA_APP]] as const) {
    await deploy({ url, key: "key-" + tenant, source: await app(dir, id, code) });
    const admin = createAdminClient({ url, tenantId: tenant, apiKey: "key-" + tenant });
    await admin.putResources(id, [{ binding: "DB", granted: true }, { binding: "CACHE", granted: true }]);
    const requests = await admin.authRequests(id);
    await admin.putGrant(id, { appPermissions: requests.requested.public.map((p) => ({ resource: "public:" + p, access: ["anonymous"] })), delegable: [], offline: false, basedOnManifest: requests.manifestHash });
    admins[tenant] = admin;
  }
  const key = await importSigningKey(keys.privateJwk, { kid: keys.publicJwk.kid });
  const tokens = createTokenClient({ url, issuer: "https://t2.host.test", key });
  return { admins, tokens };
}

let run: SupervisedWorkerd | undefined;
let dir: string | undefined;
afterEach(async () => {
  await run?.stop();
  run = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function start(workers: number, events: WatchdogEvent[]): Promise<{ urls: string[]; dir: string }> {
  dir = await mkdtemp(join(tmpdir(), "rootstock-split-"));
  const port = await freePorts(workers);
  const urls = Array.from({ length: workers }, (_, i) => "http://127.0.0.1:" + (port + i));
  run = await superviseWorkerd({
    port,
    host: "127.0.0.1",
    dataDir: join(dir, "data"),
    url: urls[0]!,
    adminKeys: "t1:key-t1,t2:key-t2",
    split: true,
    workers,
    quiet: true,
    watchdog: { intervalMs: 500, timeoutMs: 1000, failures: 2 },
    log: (e) => events.push(e),
  });
  return { urls, dir };
}

const restartsOf = (events: WatchdogEvent[], process: string) => events.filter((e) => e.event === "unresponsive" && e.process === process).length;

describe.skipIf(!built)("rootstock serve split into processes", () => {
  it("restarts only the worker process an endless loop holds up; the other worker serves other tenants' SQL and KV", async () => {
    const events: WatchdogEvent[] = [];
    const { urls, dir } = await start(2, events);
    await setUp(dir, urls[0]!, run!.operatorKey);
    const data = async (url: string) => (await (await fetch(url + "/t2/com.test.data/public/data", { signal: AbortSignal.timeout(3000) })).json()) as { hits: number; kv: string };
    expect(await data(urls[1]!)).toEqual({ hits: 1, kv: "v" });

    void fetch(urls[0] + "/t1/com.test.stuck/public/spin").catch(() => {});
    await sleep(300);
    expect(await answers(urls[0] + "/")).toBe(false);
    // The other worker process, and the state processes behind both, go on.
    expect(await data(urls[1]!)).toEqual({ hits: 2, kv: "v" });

    await until("worker-0 restarted and the app blamed", () => events.some((e) => e.event === "attributed"));
    expect(events.find((e) => e.event === "attributed")).toMatchObject({ process: "worker-0", tenantId: "t1", appId: "com.test.stuck", kind: "request" });
    await until("worker-0 answers again", () => events.filter((e) => e.event === "started" && e.process === "worker-0").length === 2);
    expect(await data(urls[0]!)).toEqual({ hits: 3, kv: "v" });
    expect([restartsOf(events, "worker-1"), restartsOf(events, "control"), restartsOf(events, "sql")]).toEqual([0, 0, 0]);
  }, 90_000);

  it("restarts the SQL process a query that never ends holds up, blames the app and suspends it after a second time", async () => {
    const events: WatchdogEvent[] = [];
    const { urls, dir } = await start(1, events);
    const url = urls[0]!;
    const { admins, tokens } = await setUp(dir, url, run!.operatorKey);
    const kv = () => fetch(url + "/t2/com.test.data/public/kv", { signal: AbortSignal.timeout(3000) }).then((r) => r.text());

    const hang = async (restarts: number) => {
      void fetch(url + "/t1/com.test.stuck/public/hang").catch(() => {});
      await sleep(300);
      // Everything that does not need SQL goes on: the gateway, KV, token exchange, the admin API.
      expect(await answers(url + "/")).toBe(true);
      expect(await kv()).toBe("v");
      expect((await tokens.exchange({ app: "com.test.data", userId: "u1", scope: "data.read" })).access_token).toBeTruthy();
      expect((await admins.t2!.authRequests("com.test.data")).manifestHash).toBeTruthy();
      await until("the sql process restarted", () => events.filter((e) => e.event === "started" && e.process === "sql").length === restarts + 1);
    };

    await hang(1);
    await until("the app blamed", () => events.some((e) => e.event === "attributed"));
    expect(events.find((e) => e.event === "attributed")).toMatchObject({ process: "sql", tenantId: "t1", appId: "com.test.stuck", kind: expect.stringMatching(/^sql\./) });
    expect((await admins.t1!.suspension("com.test.stuck")).strikes).toMatchObject([{ kind: "restart" }]);
    // SQL is back, for every app.
    expect(await (await fetch(url + "/t2/com.test.data/public/data")).json()).toEqual({ hits: 1, kv: "v" });

    await hang(2);
    await until("the app suspended", () => events.some((e) => e.event === "suspended"));
    expect(events.find((e) => e.event === "suspended")).toMatchObject({ process: "sql", tenantId: "t1", appId: "com.test.stuck", restarts: 2 });
    expect((await fetch(url + "/t1/com.test.stuck/public/hang", { signal: AbortSignal.timeout(2000) })).status).toBe(503);
    expect([restartsOf(events, "worker-0"), restartsOf(events, "control")]).toEqual([0, 0]);
  }, 90_000);
});
