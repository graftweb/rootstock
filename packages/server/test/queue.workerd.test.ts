import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { startWorkerd, type Workerd } from "./workerd-harness.js";

/*
 * Queue objects in a real workerd: batch size and wait, concurrent batches, the backlog alert, and
 * the hand-over of messages an earlier version kept in the app's state object.
 */

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/infra/${name}`, import.meta.url));
const KEK = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

const APP = String.raw`
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const q = url.searchParams.get("q");
    const n = Number(url.searchParams.get("n") ?? 1);
    const delaySeconds = Number(url.searchParams.get("delay") ?? 0);
    const from = Number(url.searchParams.get("from") ?? 1);
    switch (url.pathname) {
      case "/send":
        await env[q].sendBatch(Array.from({ length: n }, (_, i) => ({ body: { n: from + i }, delaySeconds })));
        return json({ ok: true });
      case "/results": {
        const out = {};
        for (const k of (await env.CACHE.list({ prefix: url.searchParams.get("prefix") ?? "" })).keys) out[k.name] = await env.CACHE.get(k.name, "json");
        return json(out);
      }
    }
    return json({ error: "no route" }, 404);
  },
  async queue(batch, env) {
    const now = Date.now();
    if (batch.queue === "BATCH") {
      const oldest = Math.min(...batch.messages.map((m) => m.timestamp));
      await env.CACHE.put("batch:" + crypto.randomUUID(), JSON.stringify({ size: batch.messages.length, waited: now - oldest }));
    } else if (batch.queue === "PAR") {
      await sleep(400);
      await env.CACHE.put("par:" + batch.messages[0].body.n, JSON.stringify({ start: now, end: Date.now() }));
    } else if (batch.queue === "JOBS") {
      for (const m of batch.messages) await env.CACHE.put("job:" + m.body.n, JSON.stringify({ attempts: m.attempts }));
    }
    batch.ackAll();
  },
};
`;

const manifest = {
  rootstock: 1,
  id: "com.test.queues",
  version: "1.0.0",
  compatibilityDate: "2026-12-01",
  resources: {
    CACHE: { type: "kv" },
    BATCH: { type: "queue", maxBatchSize: 2, maxWaitMs: 1500 },
    PAR: { type: "queue", maxBatchSize: 1, maxConcurrency: 3 },
    ALERT: { type: "queue", backlogAlert: 2 },
    JOBS: { type: "queue" },
  },
};

let wd: Workerd;
const base = "/acme/com.test.queues";
const post = (path: string, body: unknown) => wd.fetch(base + path, { method: "POST", body: JSON.stringify(body) });
const getJson = async (path: string) => (await wd.fetch(base + path)).json() as Promise<any>;

async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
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
  expect((await post("/install", { manifest, code: APP })).status).toBe(200);
}, 30_000);

afterAll(async () => {
  await wd?.stop();
});

describe("queue objects in workerd", () => {
  it("delivers full batches at once and a partial batch after maxWaitMs", async () => {
    expect((await wd.fetch(base + "/app/send?q=BATCH&n=3")).status).toBe(200);
    const results = await eventually(() => getJson("/app/results?prefix=batch:"), (v) => Object.keys(v).length >= 2);
    const batches = (Object.values(results) as { size: number; waited: number }[]).sort((a, b) => b.size - a.size);
    expect(batches.map((b) => b.size)).toEqual([2, 1]);
    expect(batches[0]!.waited).toBeLessThan(1400);
    expect(batches[1]!.waited).toBeGreaterThanOrEqual(1400);
  });

  it("delivers up to maxConcurrency batches at once", async () => {
    expect((await wd.fetch(base + "/app/send?q=PAR&n=3")).status).toBe(200);
    const results = await eventually(() => getJson("/app/results?prefix=par:"), (v) => Object.keys(v).length >= 3);
    const runs = Object.values(results) as { start: number; end: number }[];
    expect(runs).toHaveLength(3);
    const overlapping = runs.filter((a) => runs.some((b) => b !== a && b.start < a.end && a.start < b.end));
    expect(overlapping.length).toBeGreaterThanOrEqual(2);
  });

  it("alerts when the backlog reaches backlogAlert, in the queue list and in usage", async () => {
    expect((await wd.fetch(base + "/app/send?q=ALERT&n=1&delay=3600")).status).toBe(200);
    let alert = (((await getJson("/admin/queues")) as { items: any[] }).items).find((q) => q.binding === "ALERT");
    expect(alert).toMatchObject({ backlog: 1, backlogAlert: 2, alerting: false });
    expect((await wd.fetch(base + "/app/send?q=ALERT&n=1&delay=3600")).status).toBe(200);
    alert = (((await getJson("/admin/queues")) as { items: any[] }).items).find((q) => q.binding === "ALERT");
    expect(alert).toMatchObject({ backlog: 2, backlogAlert: 2, alerting: true });
    expect(alert.oldestAgeMs).toBeGreaterThanOrEqual(0);
    const usage = await getJson("/admin/usage");
    expect(usage.resources.ALERT).toMatchObject({ type: "queue", backlog: 2, backlogAlert: 2, alerting: true });
    expect(usage.resources.BATCH).toEqual({ type: "queue", backlog: 0 });
  });

  it("lists every queue with its settings", async () => {
    const queues = ((await getJson("/admin/queues")) as { items: any[] }).items;
    expect(queues.map((q) => q.binding).sort()).toEqual(["ALERT", "BATCH", "JOBS", "PAR"]);
    expect(queues.find((q) => q.binding === "BATCH")).toMatchObject({ maxBatchSize: 2, maxWaitMs: 1500, maxConcurrency: 1, maxRetries: 3, deadLetterEnabled: true });
    expect(queues.find((q) => q.binding === "PAR")).toMatchObject({ maxBatchSize: 1, maxWaitMs: 0, maxConcurrency: 3 });
  });

  it("takes over messages and dead letters an earlier version kept in the app's state object", async () => {
    const legacy = {
      queue: "JOBS",
      messages: [
        { id: "legacy-1", body: JSON.stringify({ n: 1 }), attempts: 0 },
        { id: "legacy-2", body: JSON.stringify({ n: 2 }), attempts: 1 },
      ],
      dead: [{ id: "legacy-dead", body: JSON.stringify({ n: 9 }), attempts: 4 }],
    };
    expect((await post("/legacy", legacy)).status).toBe(200);
    // The state object's alarm hands them over; the queue object delivers them.
    const jobs = await eventually(() => getJson("/app/results?prefix=job:"), (v) => Object.keys(v).length >= 2);
    expect(jobs).toEqual({ "job:1": { attempts: 1 }, "job:2": { attempts: 2 } });
    const queues = ((await getJson("/admin/queues")) as { items: any[] }).items;
    expect(queues.find((q) => q.binding === "JOBS")).toMatchObject({ backlog: 0, deadLetter: 1 });
    const dead = await getJson("/admin/queues/JOBS/dead-letter");
    expect(dead.items).toEqual([expect.objectContaining({ id: "legacy-dead", body: { n: 9 }, attempts: 4, error: "seeded" })]);
    // Moved once: asking again finds nothing more to move.
    expect((((await getJson("/admin/queues")) as { items: any[] }).items).find((q) => q.binding === "JOBS").deadLetter).toBe(1);
  });

  it("keeps messages while the app is offline, without counting attempts", async () => {
    expect((await post("/offline", {})).status).toBe(200);
    expect((await wd.fetch(base + "/app/send?q=JOBS&n=1&from=100")).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1000));
    let jobs = (((await getJson("/admin/queues")) as { items: any[] }).items).find((q) => q.binding === "JOBS");
    expect(jobs).toMatchObject({ backlog: 1, deadLetter: 1 });
    expect((await wd.fetch(base + "/offline?on=false", { method: "POST" })).status).toBe(200);
    const done = await eventually(() => getJson("/app/results?prefix=job:"), (v) => v["job:100"] !== undefined, 30_000);
    // Delivered once the app was back, as its first attempt.
    expect(done["job:100"]).toEqual({ attempts: 1 });
    jobs = (((await getJson("/admin/queues")) as { items: any[] }).items).find((q) => q.binding === "JOBS");
    expect(jobs).toMatchObject({ backlog: 0, deadLetter: 1 });
  }, 40_000);

  it("stops a queue that leaves the manifest and keeps its messages", async () => {
    const { ALERT: _, ...rest } = manifest.resources;
    expect((await post("/install", { manifest: { ...manifest, resources: rest }, code: APP })).status).toBe(200);
    expect((((await getJson("/admin/queues")) as { items: any[] }).items).map((q) => q.binding).sort()).toEqual(["BATCH", "JOBS", "PAR"]);
    expect((await post("/install", { manifest, code: APP })).status).toBe(200);
    expect((((await getJson("/admin/queues")) as { items: any[] }).items).find((q) => q.binding === "ALERT")).toMatchObject({ backlog: 2 });
  });
});
