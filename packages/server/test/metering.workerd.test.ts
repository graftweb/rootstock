/// <reference types="node" />
/*
 * Metering and usage alerts in a real workerd process: what requests, events and binding calls
 * count, the series API, and the webhook (signed, once per window, retried).
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server as HttpServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateSigningKey, importSigningKey, signAdminJwt, verifyWebhook, type SigningKey } from "@graftweb/rootstock-host";
import { packageDigest, type MetricsSeries, type UsageAlertEvent, type UsageAlerts } from "@graftweb/rootstock-protocol";
import { workerdConfig, workerdDirectories } from "../src/workerd.js";
import { freePorts, untilReady } from "./helpers/port.js";
import { storedZip } from "./helpers/zip.js";

const KEY = "test-admin-key";
const OPERATOR = "test-operator-key";
let dir: string;
let child: ChildProcess;
let base: string;
let host: SigningKey;
let hooks: HttpServer;
let hookUrl: string;
const received: { body: string; signature: string | null; id: string | null }[] = [];
let failNext = 0;

const WORKER = `export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/work") {
      await env.DB.prepare("SELECT 1").all();
      await env.DB.prepare("SELECT 2").all();
      await env.KV.put("k", "v");
      await env.FILES.head("nothing");
      await env.JOBS.send({ n: 1 }, { delaySeconds: 3600 });
      return new Response("ok");
    }
    if (path === "/fail") return new Response("no", { status: 500 });
    return new Response("not found", { status: 404 });
  },
};`;

const admin = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: "Bearer " + KEY, "content-type": "application/json", ...(init.headers as Record<string, string>) } });
const call = async (path: string) => fetch(base + "/acme/com.acme.meter" + path, { headers: { authorization: "Bearer " + (await signAdminJwt(host, { tenantId: "acme", url: base })) } });

async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 250));
  }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rootstock-meter-"));
  const script = join(dir, "worker.js");
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/bundle.mjs", import.meta.url)), script], { stdio: "inherit" });
  hooks = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      // Only the webhook's calls: a stray request (another test's, to a port it took for its own) is not one.
      if (req.method !== "POST" || req.url !== "/hook" || !req.headers["rootstock-webhook-id"]) {
        res.statusCode = 404;
        return res.end();
      }
      received.push({ body, signature: req.headers["rootstock-signature"] as string, id: req.headers["rootstock-webhook-id"] as string });
      res.statusCode = failNext-- > 0 ? 500 : 204;
      res.end();
    });
  });
  await new Promise<void>((r) => hooks.listen(0, "127.0.0.1", () => r()));
  hookUrl = "http://127.0.0.1:" + (hooks.address() as { port: number }).port + "/hook";
  const port = await freePorts();
  base = "http://127.0.0.1:" + port;
  const config = workerdConfig({ port, dataDir: dir, url: base, kek: btoa("k".repeat(32)), adminKeys: "acme:" + KEY, operatorKey: OPERATOR, workerScript: script, configDir: dir });
  for (const d of workerdDirectories({ dataDir: dir })) await mkdir(d, { recursive: true });
  await writeFile(join(dir, "workerd.capnp"), config);
  const workerd = "workerd";
  const bin = ((await import(workerd)) as { default: string }).default;
  child = spawn(bin, ["serve", join(dir, "workerd.capnp"), "--experimental"], { stdio: ["ignore", "inherit", "inherit"] });
  await untilReady(child, base + "/", 30_000);
  const { publicJwk, privateJwk } = await generateSigningKey();
  host = await importSigningKey(privateJwk);
  const reg = await fetch(base + "/v1/tenants/acme", {
    method: "PUT",
    headers: { authorization: "Bearer " + OPERATOR, "content-type": "application/json" },
    body: JSON.stringify({ issuer: "https://acme.example", jwks: { keys: [publicJwk] } }),
  });
  expect(reg.status).toBe(200);
}, 60_000);

afterAll(async () => {
  const exited = child?.exitCode !== null ? Promise.resolve() : new Promise((r) => child.once("exit", r));
  child?.kill();
  await exited;
  hooks?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("metering on workerd", () => {
  let secret: string;

  it("configures usage alerts, with the secret shown once", async () => {
    const bad = await admin("/v1/metrics/alerts", { method: "PUT", body: JSON.stringify({ url: "http://example.com/hook", rules: [] }) });
    expect(bad.status).toBe(400);
    const put = await admin("/v1/metrics/alerts", {
      method: "PUT",
      body: JSON.stringify({ url: hookUrl, rules: [{ id: "busy", appId: "com.acme.meter", metric: "requests", window: "1h", threshold: 7 }, { id: "queues", metric: "queueCalls", window: "1d", threshold: 1000 }] }),
    });
    expect(put.status, await put.clone().text()).toBe(200);
    const created = (await put.json()) as UsageAlerts;
    expect(created.secret).toMatch(/^whsec_/);
    secret = created.secret!;
    const read = (await (await admin("/v1/metrics/alerts")).json()) as UsageAlerts;
    expect(read).toMatchObject({ url: hookUrl, rules: created.rules });
    expect(read.secret).toBeUndefined();
    // A second PUT keeps the secret unless asked to rotate it.
    const again = (await (await admin("/v1/metrics/alerts", { method: "PUT", body: JSON.stringify({ url: hookUrl, rules: created.rules }) })).json()) as UsageAlerts;
    expect(again.secret).toBeUndefined();
  });

  it("counts requests, errors, wall time and binding calls, and calls the webhook once per window", { timeout: 120_000 }, async () => {
    const files: Record<string, string> = {
      "rootstock.json": JSON.stringify({
        rootstock: 1,
        id: "com.acme.meter",
        version: "1.0.0",
        compatibilityDate: "2026-12-01",
        resources: { DB: { type: "sql" }, KV: { type: "kv" }, FILES: { type: "blob" }, JOBS: { type: "queue" } },
      }),
      "worker/index.js": WORKER,
    };
    const enc = new TextEncoder();
    const digest = await packageDigest(Object.entries(files).map(([p, c]) => [p, enc.encode(c)] as const));
    expect((await admin("/v1/apps/com.acme.meter/packages/" + digest, { method: "PUT", body: storedZip(files) })).status).toBe(201);
    expect((await admin("/v1/apps/com.acme.meter/deployments", { method: "POST", body: JSON.stringify({ digest }) })).status).toBe(201);
    await new Promise((r) => setTimeout(r, 1100));

    for (let i = 0; i < 3; i++) expect(await (await call("/work")).text()).toBe("ok");
    expect((await call("/fail")).status).toBe(500);
    expect((await call("/missing")).status).toBe(404);
    const series = () => admin("/v1/apps/com.acme.meter/metrics?step=5m&from=" + (Date.now() - 3_600_000)).then((r) => r.json() as Promise<MetricsSeries>);
    const s = await eventually(series, (v) => v.totals.requests >= 5);
    expect(s.totals).toMatchObject({ requests: 5, errors: 1, clientErrors: 1, sqlCalls: 6, kvCalls: 3, blobCalls: 3, queueCalls: 3, events: 0, egressRequests: 0 });
    expect(s.totals.wallMs).toBeGreaterThan(0);
    expect(s.stepMs).toBe(300_000);
    expect(s.points.length).toBeGreaterThanOrEqual(1);
    expect((await admin("/v1/apps/com.acme.meter/metrics?step=7m")).status).toBe(400);
    const daily = (await (await admin("/v1/apps/com.acme.meter/metrics?step=1d&from=" + (Date.now() - 3 * 86_400_000))).json()) as MetricsSeries;
    expect(daily.totals.requests).toBe(5);
    expect(received).toHaveLength(0);

    // Past the threshold of 7 requests this hour: one webhook call, the first answered with 500 and retried.
    failNext = 1;
    for (let i = 0; i < 4; i++) await (await call("/work")).arrayBuffer();
    await eventually(async () => received.length, (n) => n >= 1);
    const first = received[0]!;
    const event = (await verifyWebhook(secret, { body: first.body, signature: first.signature })) as UsageAlertEvent;
    expect(event).toMatchObject({ type: "usage.threshold", tenantId: "acme", appId: "com.acme.meter", rule: { id: "busy" } });
    expect(event.value).toBeGreaterThanOrEqual(7);
    expect(event.windowEnd - event.windowStart).toBe(3_600_000);
    expect(first.id).toBe(event.id);
    await expect(verifyWebhook("whsec_other", { body: first.body, signature: first.signature })).rejects.toThrow(/does not match/);
    await eventually(async () => received.length, (n) => n >= 2, 60_000);
    expect(received[1]!.id).toBe(first.id);
    // More requests in the same hour do not call it again.
    for (let i = 0; i < 3; i++) await (await call("/work")).arrayBuffer();
    await new Promise((r) => setTimeout(r, 1500));
    expect(received).toHaveLength(2);
  });

  it("deletes the alerts", async () => {
    expect((await admin("/v1/metrics/alerts", { method: "DELETE" })).status).toBe(204);
    expect((await admin("/v1/metrics/alerts")).status).toBe(404);
  });
});
