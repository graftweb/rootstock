/// <reference types="node" />
/*
 * The app log on workerd: request and event entries from the platform, console output and
 * exceptions from the app's worker, GET /v1/apps/{appId}/logs, and the JSON lines on stdout.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packageDigest, type LogEntry, type LogPage } from "@graftweb/rootstock-protocol";
import { workerdConfig, workerdDirectories } from "../src/workerd.js";
import { hostCredentials } from "./helpers/host-jwt.js";
import { storedZip } from "./helpers/zip.js";

const ADMIN = "test-admin-key";
const OPERATOR = "test-operator-key";
const APP = "com.acme.logs";
let dir: string;
let child: ChildProcess;
let base: string;
let events: string;
let stdout = "";

const WORKER = `
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/hello":
        console.log("hello", { n: 1 });
        console.warn("careful");
        console.error("the key is " + env.API_KEY);
        return new Response("hi");
      case "/later":
        ctx.waitUntil(new Promise((r) => setTimeout(r, 50)).then(() => console.log("after the response")));
        return new Response("soon");
      case "/throw":
        throw new Error("boom");
      case "/call":
        return env.RS.app(env.RS.appId).fetch("/hello?secret=1");
      case "/many":
        for (let i = 0; i < 150; i++) console.log("line " + i);
        return new Response("many");
    }
    return new Response("ok");
  },
  async scheduled(event) {
    console.info("tick " + event.name);
  },
};
`;

const admin = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: "Bearer " + ADMIN, "content-type": "application/json", ...(init.headers as Record<string, string>) } });
let hostAuth: () => Promise<Record<string, string>>;
const app = async (path: string) => fetch(base + "/acme/" + APP + path, { headers: await hostAuth() });
const logs = async (query = "") => {
  const res = await admin("/v1/apps/" + APP + "/logs" + query);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as LogPage;
};

/** Poll the log until it has an entry matching `ok` (writes are batched for a moment). */
async function until(ok: (e: LogEntry) => boolean, query = "?limit=1000"): Promise<LogEntry[]> {
  for (let i = 0; i < 50; i++) {
    const page = await logs(query);
    if (page.items.some(ok)) return page.items;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("no such log entry; the log has " + JSON.stringify((await logs(query)).items));
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rootstock-observe-"));
  const script = join(dir, "worker.js");
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/bundle.mjs", import.meta.url)), script], { stdio: "inherit" });
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = "http://127.0.0.1:" + port;
  events = "http://127.0.0.1:" + (port + 1);
  let config = workerdConfig({ port, dataDir: dir, url: base, kek: btoa("k".repeat(32)), adminKeys: "acme:" + ADMIN, operatorKey: OPERATOR, workerScript: script, configDir: dir });
  // A test-only front door to the events entrypoint, as infra's schedulers would call it.
  config = config.replace("  sockets = [", `  sockets = [
    (name = "events", address = "127.0.0.1:${port + 1}", http = (), service = "events-door"),`).replace(
    "  services = [",
    `  services = [
    (name = "events-door", worker = (
      modules = [(name = "door.js", esModule = "export default { async fetch(r, env) { const b = await r.json(); return Response.json(await env.EVENTS.deliver(b.tenantId, b.appId, b.event)); } };")],
      compatibilityDate = "2026-12-01",
      bindings = [(name = "EVENTS", service = (name = "rootstock", entrypoint = "EventsEntrypoint"))],
    )),`,
  );
  for (const d of workerdDirectories({ dataDir: dir })) await mkdir(d, { recursive: true });
  await writeFile(join(dir, "workerd.capnp"), config);
  const workerd = "workerd";
  const bin = ((await import(workerd)) as { default: string }).default;
  child = spawn(bin, ["serve", join(dir, "workerd.capnp"), "--experimental"], { stdio: ["ignore", "pipe", "inherit"] });
  child.stdout!.on("data", (d: Buffer) => (stdout += d.toString()));
  for (let i = 0; i < 100; i++) {
    if (await fetch(base + "/").then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  hostAuth = await hostCredentials(base, OPERATOR, "acme");

  const manifest = { rootstock: 1, id: APP, version: "1.0.0", compatibilityDate: "2026-12-01", secrets: [{ name: "API_KEY", required: true }], auth: { scopes: { "logs.read": { description: "read" } } } };
  const files = { "rootstock.json": JSON.stringify(manifest), "worker/index.js": WORKER };
  const enc = new TextEncoder();
  const digest = await packageDigest(Object.entries(files).map(([p, c]) => [p, enc.encode(c)] as const));
  expect((await admin("/v1/apps/" + APP + "/secrets/API_KEY", { method: "PUT", body: JSON.stringify({ value: "s3cret-value" }) })).ok).toBe(true);
  expect((await admin("/v1/apps/" + APP + "/packages/" + digest, { method: "PUT", body: storedZip(files) })).ok).toBe(true);
  const dep = await admin("/v1/apps/" + APP + "/deployments", { method: "POST", body: JSON.stringify({ digest }) });
  expect(dep.status, await dep.clone().text()).toBe(201);
}, 30_000);

afterAll(async () => {
  child?.kill();
  if (dir) await rm(dir, { recursive: true, force: true });
});

const message = (e: LogEntry | undefined) => (e as { message?: string } | undefined)?.message;

describe("the app log on workerd", () => {
  it("records each request, without its query", async () => {
    const res = await app("/hello?token=abc");
    expect(await res.text()).toBe("hi");
    const requestId = res.headers.get("rootstock-request-id")!;
    const items = await until((e) => e.type === "request" && e.requestId === requestId);
    const entry = items.find((e) => e.type === "request" && e.requestId === requestId)!;
    expect(entry).toMatchObject({ type: "request", method: "GET", path: "/hello", status: 200, principal: "host" });
    expect(entry.deployment).toMatch(/.+/);
    expect(typeof (entry as { wallMs: number }).wallMs).toBe("number");
    expect(JSON.stringify(items)).not.toContain("token=abc");
  });

  it("collects console output with its request and masks secrets", async () => {
    const res = await app("/hello");
    const requestId = res.headers.get("rootstock-request-id")!;
    const items = await until((e) => e.type === "console" && e.requestId === requestId && (e as { level: string }).level === "error");
    const lines = items.filter((e) => e.type === "console" && e.requestId === requestId).map((e) => [(e as { level: string }).level, message(e)]);
    expect(lines).toEqual([
      ["log", 'hello {"n":1}'],
      ["warn", "careful"],
      ["error", "the key is ***"],
    ]);
    expect(JSON.stringify(await logs("?limit=1000"))).not.toContain("s3cret-value");
  });

  it("records exceptions and the platform's error answers", async () => {
    const res = await app("/throw");
    expect(res.status).toBe(500);
    const requestId = res.headers.get("rootstock-request-id")!;
    const items = await until((e) => e.type === "exception" && e.requestId === requestId);
    expect(message(items.find((e) => e.type === "exception" && e.requestId === requestId))).toMatch(/^Error: boom/);
    expect(items.find((e) => e.type === "request" && e.requestId === requestId)).toMatchObject({ status: 500 });
    const denied = await fetch(base + "/acme/" + APP + "/hello");
    const deniedId = denied.headers.get("rootstock-request-id")!;
    const all = await until((e) => e.requestId === deniedId);
    expect(all.find((e) => e.requestId === deniedId)).toMatchObject({ type: "request", status: 401, code: "E_UNAUTHENTICATED" });
  });

  it("sends lines logged after the response with a later request", async () => {
    await app("/later");
    await new Promise((r) => setTimeout(r, 100));
    await app("/");
    await until((e) => e.type === "console" && message(e) === "after the response");
  });

  it("caps what one request logs", async () => {
    const res = await app("/many");
    const requestId = res.headers.get("rootstock-request-id")!;
    const items = await until((e) => e.type === "console" && /more log lines were dropped/.test(message(e) ?? ""), "?type=console&limit=1000");
    expect(items.filter((e) => e.requestId === requestId).length).toBe(99);
  });

  it("records app-to-app calls in the target's log", async () => {
    const res = await app("/call");
    expect(await res.text()).toBe("hi");
    const items = await until((e) => e.type === "request" && (e as { callerApp?: string }).callerApp === APP);
    expect(items.find((e) => e.type === "request" && (e as { callerApp?: string }).callerApp === APP)).toMatchObject({ path: "/hello", principal: "app", status: 200, requestId: res.headers.get("rootstock-request-id") });
  });

  it("records platform events", async () => {
    const outcome = await fetch(events, { method: "POST", body: JSON.stringify({ tenantId: "acme", appId: APP, event: { type: "scheduled", event: { name: "nightly", cron: "* * * * *", scheduledTime: 0, attempt: 1 } } }) }).then((r) => r.json());
    expect(outcome).toEqual({ status: 204 });
    const scheduled = (e: LogEntry) => e.type === "event" && e.event === "scheduled";
    const items = await until(scheduled);
    const event = items.find(scheduled)!;
    expect(event).toMatchObject({ event: "scheduled", status: 204 });
    expect(items.find((e) => e.type === "console" && e.requestId === event.requestId)).toMatchObject({ level: "info", message: "tick nightly" });
  });

  it("pages and filters", async () => {
    const all = (await logs("?limit=1000")).items;
    const ids = all.map((e) => Number(e.id));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    const last2 = await logs("?limit=2");
    expect(last2.items.map((e) => e.id)).toEqual(all.slice(-2).map((e) => e.id));
    expect(last2.cursor).toBe(all[all.length - 1]!.id);
    const after = await logs("?limit=3&after=" + all[1]!.id);
    expect(after.items.map((e) => e.id)).toEqual(all.slice(2, 5).map((e) => e.id));
    const before = await logs("?limit=2&before=" + all[4]!.id);
    expect(before.items.map((e) => e.id)).toEqual(all.slice(2, 4).map((e) => e.id));
    const empty = await logs("?after=" + all[all.length - 1]!.id);
    expect(empty).toEqual({ items: [], cursor: all[all.length - 1]!.id });
    expect((await logs("?type=request&limit=1000")).items.every((e) => e.type === "request")).toBe(true);
    const one = all.find((e) => e.type === "exception")!;
    expect((await logs("?requestId=" + one.requestId)).items.every((e) => e.requestId === one.requestId)).toBe(true);
    for (const q of ["?limit=0", "?limit=x", "?after=-1", "?type=nope"]) expect((await admin("/v1/apps/" + APP + "/logs" + q)).status, q).toBe(400);
    expect((await admin("/v1/apps/" + APP + "/logs", { method: "POST" })).status).toBe(405);
    expect((await fetch(base + "/v1/apps/" + APP + "/logs")).status).toBe(401);
  });

  it("prints every entry as one JSON line", () => {
    const lines = stdout.split("\n").filter((l) => l.startsWith('{"rootstock":"log"'));
    expect(lines.length).toBeGreaterThan(5);
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.every((l) => l.tenantId === "acme" && l.appId === APP)).toBe(true);
    expect(parsed.some((l) => l.type === "request")).toBe(true);
    expect(parsed.some((l) => l.type === "console")).toBe(true);
    expect(stdout).not.toContain("s3cret-value");
  });
});
