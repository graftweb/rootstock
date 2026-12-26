/// <reference types="node" />
/*
 * The circuit breaker in a real workerd process, with short cooldowns: the cap per caller, the
 * probes after a cooldown (passed, failed), the alerts (log entry, audit, webhook), and a wall
 * clock that runs out while the app waits on the platform, which is no strike.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server as HttpServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOperatorClient, generateSigningKey, importSigningKey, signAdminJwt, verifyWebhook } from "@graftweb/rootstock-host";
import { packageDigest, type AppSuspension, type BreakerAlertEvent, type LogPage, type UsageAlerts } from "@graftweb/rootstock-protocol";
import { workerdConfig, workerdDirectories } from "../src/workerd.js";
import { storedZip } from "./helpers/zip.js";

const KEY = "test-admin-key";
const OPERATOR = "test-operator-key";
const APP = "com.acme.brk";
let dir: string;
let child: ChildProcess;
let base: string;
let events: string;
let hostAuth: () => Promise<Record<string, string>>;
let hooks: HttpServer;
let hookUrl: string;
let secret: string;
const received: { body: string; signature: string | null }[] = [];

const WORKER = `export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/limit") throw new Error("Too many subrequests.");
    if (path === "/stall") {
      await new Promise((r) => setTimeout(r, 45_000));
      return new Response("late");
    }
    // Waits on another app (here itself), or on the host backend.
    if (path === "/wait") return env.RS.app(env.RS.appId).fetch("/stall");
    if (path === "/host") return env.RS.host().fetch("/slow");
    return new Response("ok");
  },
  async scheduled(event) {
    if (event.name === "limit") throw new Error("Too many subrequests.");
  },
};`;

const admin = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: "Bearer " + KEY, "content-type": "application/json", ...(init.headers as Record<string, string>) } });
const call = async (path: string) => fetch(base + "/acme/" + APP + path, { headers: await hostAuth() });
const state = async () => (await (await admin("/v1/apps/" + APP + "/suspension")).json()) as AppSuspension;
const scheduled = (name: string) =>
  fetch(events, { method: "POST", body: JSON.stringify({ tenantId: "acme", appId: APP, event: { type: "scheduled", event: { name, cron: "0 0 1 1 *", scheduledTime: 0, attempt: 1 } } }) });
const sleepUntil = async (at: number) => new Promise((r) => setTimeout(r, Math.max(0, at - Date.now()) + 50));

async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Three strikes from the host (two of them count) and one from an event: suspended. */
async function suspend(): Promise<AppSuspension> {
  for (let i = 0; i < 3; i++) await (await call("/limit")).body?.cancel();
  expect((await state()).suspended).toBeNull();
  await (await scheduled("limit")).body?.cancel();
  return state();
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rootstock-breaker-"));
  const script = join(dir, "worker.js");
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/bundle.mjs", import.meta.url)), script], { stdio: "inherit" });
  hooks = createServer((req, res) => {
    if (req.url === "/slow") return; // a host backend that never answers
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ body, signature: req.headers["rootstock-signature"] as string });
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise<void>((r) => hooks.listen(0, "127.0.0.1", () => r()));
  hookUrl = "http://127.0.0.1:" + (hooks.address() as { port: number }).port + "/hook";
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = "http://127.0.0.1:" + port;
  events = "http://127.0.0.1:" + (port + 1);
  let config = workerdConfig({
    port,
    dataDir: dir,
    url: base,
    kek: btoa("k".repeat(32)),
    adminKeys: "acme:" + KEY,
    operatorKey: OPERATOR,
    workerScript: script,
    configDir: dir,
    breaker: JSON.stringify({ strikes: 3, perCaller: 2, cooldownSeconds: [1, 2], probes: 2 }),
  });
  // A test-only front door to the events entrypoint, as infra's schedulers would call it.
  config = config
    .replace("  sockets = [", `  sockets = [
    (name = "events", address = "127.0.0.1:${port + 1}", http = (), service = "events-door"),`)
    .replace("  services = [", `  services = [
    (name = "events-door", worker = (
      modules = [(name = "door.js", esModule = "export default { async fetch(r, env) { const b = await r.json(); return Response.json(await env.EVENTS.deliver(b.tenantId, b.appId, b.event)); } };")],
      compatibilityDate = "2026-12-01",
      bindings = [(name = "EVENTS", service = (name = "rootstock", entrypoint = "EventsEntrypoint"))],
    )),`);
  for (const d of workerdDirectories({ dataDir: dir })) await mkdir(d, { recursive: true });
  await writeFile(join(dir, "workerd.capnp"), config);
  const workerd = "workerd";
  const bin = ((await import(workerd)) as { default: string }).default;
  child = spawn(bin, ["serve", join(dir, "workerd.capnp"), "--experimental"], { stdio: ["ignore", "inherit", "inherit"] });
  for (let i = 0; i < 300 && !(await fetch(base + "/").then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 100));
  const { publicJwk, privateJwk } = await generateSigningKey();
  const hooksBase = hookUrl.slice(0, -"/hook".length);
  await createOperatorClient({ url: base, operatorKey: OPERATOR }).putTenant("acme", { issuer: "https://host.test/acme", jwks: { keys: [publicJwk] }, hostUrl: hooksBase });
  const key = await importSigningKey(privateJwk);
  hostAuth = async () => ({ authorization: "Bearer " + (await signAdminJwt(key, { tenantId: "acme", url: base })) });

  const files: Record<string, string> = {
    "rootstock.json": JSON.stringify({ rootstock: 1, id: APP, version: "1.0.0", compatibilityDate: "2026-12-01", schedules: [{ name: "limit", cron: "0 0 1 1 *" }], auth: { scopes: { "brk.call": { description: "call it" } } } }),
    "worker/index.js": WORKER,
  };
  const enc = new TextEncoder();
  const digest = await packageDigest(Object.entries(files).map(([p, c]) => [p, enc.encode(c)] as const));
  expect((await admin("/v1/apps/" + APP + "/packages/" + digest, { method: "PUT", body: storedZip(files) })).status).toBe(201);
  expect((await admin("/v1/apps/" + APP + "/deployments", { method: "POST", body: JSON.stringify({ digest }) })).status).toBe(201);
  const alerts = (await (await admin("/v1/metrics/alerts", { method: "PUT", body: JSON.stringify({ url: hookUrl, rules: [] }) })).json()) as UsageAlerts;
  secret = alerts.secret!;
}, 60_000);

afterAll(async () => {
  const exited = child?.exitCode !== null ? Promise.resolve() : new Promise((r) => child.once("exit", r));
  child?.kill();
  await exited;
  hooks?.closeAllConnections();
  hooks?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("circuit breaker on workerd", () => {
  it("caps the strikes of one caller, and resumes an app whose probes pass after the cooldown", async () => {
    const s = await suspend();
    expect(s.strikes.map((x) => [x.kind, x.caller])).toEqual([["limit", "host"], ["limit", "host"], ["limit", "host"], ["limit", undefined]]);
    const suspended = s.suspended!;
    expect(suspended).toMatchObject({ level: 1, reason: { kind: "limit", strikes: 3 }, probes: { passed: 0, running: 0, needed: 2 } });
    expect(suspended.retryAt).toBe(suspended.suspendedAt + 1000);
    const refused = await call("/");
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { error: { code: string; detail: Record<string, unknown> } }).error).toMatchObject({ code: "E_APP_SUSPENDED", detail: { level: 1, retryAt: suspended.retryAt } });

    await sleepUntil(suspended.retryAt!);
    expect(await (await call("/")).text()).toBe("ok");
    expect((await state()).suspended).toMatchObject({ probes: { passed: 1, running: 0, needed: 2 } });
    expect(await (await call("/")).text()).toBe("ok");
    expect(await state()).toEqual({ appId: APP, suspended: null, strikes: [] });
    expect(await (await call("/")).text()).toBe("ok");

    const audit = (await (await admin("/v1/audit?appId=" + APP)).json()) as { items: { action: string; actor: { kind: string } }[] };
    expect(audit.items.filter((e) => e.actor.kind === "platform").map((e) => e.action)).toEqual(["app.suspend", "app.resume"]);
    const log = (await (await admin("/v1/apps/" + APP + "/logs?type=alert")).json()) as LogPage;
    expect(log.items).toMatchObject([
      { type: "alert", resource: "breaker", suspension: { level: 1 } },
      { type: "alert", resource: "breaker", message: expect.stringContaining("resumed") },
    ]);
    await eventually(async () => received.length, (n) => n >= 2);
    const sent = await Promise.all(received.map((r) => verifyWebhook(secret, { body: r.body, signature: r.signature })));
    expect(sent.map((e) => e.type).sort()).toEqual(["app.resumed", "app.suspended"]);
    expect(sent.find((e) => e.type === "app.suspended") as BreakerAlertEvent).toMatchObject({ tenantId: "acme", appId: APP, suspension: { level: 1 } });
  });

  it("suspends the app again, a level up, when a probe fails", async () => {
    const first = (await suspend()).suspended!;
    await sleepUntil(first.retryAt!);
    expect((await call("/limit")).status).toBe(503);
    const again = (await state()).suspended!;
    expect(again).toMatchObject({ level: 2, reason: { kind: "limit", probe: true }, probes: { passed: 0, running: 0 } });
    expect(again.retryAt).toBe(again.suspendedAt + 2000);
    expect((await call("/")).status).toBe(503);
    await sleepUntil(again.retryAt!);
    expect(await (await call("/")).text()).toBe("ok");
    expect(await (await call("/")).text()).toBe("ok");
    expect((await state()).suspended).toBeNull();
  });

  it("counts a slow App → App call against the called app, not the caller", { timeout: 90_000 }, async () => {
    const res = await call("/wait");
    expect(res.status, await res.clone().text()).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("E_LIMIT_EXCEEDED");
    // The called invocation, stuck in its own code, times out first (within what is left of its caller's wall
    // clock) and counts; the caller, waiting on it, does not.
    const s = await state();
    expect(s.strikes).toMatchObject([{ kind: "timeout", caller: "app:" + APP }]);
    expect(s.suspended).toBeNull();
  });

  it("counts no strike when the wall clock runs out while the app waits on the platform", { timeout: 90_000 }, async () => {
    await admin("/v1/apps/" + APP + "/suspension", { method: "DELETE" });
    const started = Date.now();
    const res = await call("/host");
    expect(res.status, await res.clone().text()).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("E_LIMIT_EXCEEDED");
    // The wrapper answered just before the wall clock, for the platform.
    expect(Date.now() - started).toBeLessThan(30_000);
    expect((await state()).strikes).toEqual([]);
  });
});
