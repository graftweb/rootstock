/// <reference types="node" />
/*
 * The platform worker in a real workerd process: upload, deploy, call, roll back, events.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { createOperatorClient } from "@graftweb/rootstock-host";
import { appOriginKey, packageDigest, sourceDigest } from "@graftweb/rootstock-protocol";
import { workerdConfig, workerdDirectories } from "../src/workerd.js";
import { readZip } from "../src/control/zip.js";
import { hostCredentials } from "./helpers/host-jwt.js";
import { freePorts, untilReady } from "./helpers/port.js";
import { storedZip } from "./helpers/zip.js";

const ADMIN = "test-admin-key";
const OPERATOR = "test-operator-key";
let dir: string;
let child: ChildProcess;
let base: string;
let events: string;

const APP = `
import data from "./data.json";
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/whoami":
        return Response.json({
          principal: ctx.principal,
          rs: { tenantId: env.RS.tenantId, appId: env.RS.appId, deployment: env.RS.deployment },
          greeting: env.GREETING,
          data,
          url: request.url,
          headers: [...request.headers.keys()],
        });
      case "/net": {
        const r = await fetch(url.searchParams.get("to"));
        return new Response(await r.text(), { status: r.status });
      }
      case "/host": {
        const r = await env.RS.host().fetch(url.searchParams.get("path"));
        return Response.json({ status: r.status, location: r.headers.get("location"), body: await r.text() });
      }
      case "/call":
        return env.RS.app(url.searchParams.get("app")).fetch(url.searchParams.get("path") ?? "/whoami?from=call", url.searchParams.get("path") ? { method: "POST", body: JSON.stringify({ queue: "JOBS", messages: [] }) } : undefined);
      case "/many": {
        // n subrequests: global fetch() and env.RS calls, alternating.
        const n = Number(url.searchParams.get("n"));
        for (let i = 0; i < n; i++) {
          const r = i % 2 ? await env.RS.app("com.acme.missing").fetch("/") : await fetch("https://example.com/");
          await r.body?.cancel();
        }
        return new Response("made " + n);
      }
      case "/cookies": {
        const res = new Response(request.headers.get("cookie") ?? "");
        res.headers.append("Set-Cookie", "__Host-s=1; Secure; Path=/; HttpOnly");
        res.headers.append("Set-Cookie", "wide=2; Domain=localhost; Path=/");
        return res;
      }
      case "/throw":
        throw new Error("boom");
      case "/limit":
        throw new Error("Too many subrequests.");
      case "/public/ping":
        return new Response("pong", { headers: { "Set-Cookie": "a=b" } });
      case "/__rootstock/events/scheduled":
        return new Response("fetch got it");
    }
    return new Response("v" + env.VERSION + " " + url.pathname);
  },
  async scheduled(event, env, ctx) {
    if (event.name === "fail") throw new Error("scheduled failed");
  },
  async queue(batch, env, ctx) {
    for (const m of batch.messages) {
      if (m.body === "retry") m.retry({ delaySeconds: 5 });
      else if (m.body === "ack") m.ack();
    }
    if (batch.messages.some((m) => m.body === "throw")) throw new Error("queue failed");
  },
};
`;

async function pkg(version: string, extra: Record<string, string> = {}, more: Record<string, unknown> = {}) {
  const manifest = {
    ...more,
    rootstock: 1,
    id: "com.acme.hello",
    version,
    compatibilityDate: "2026-12-01",
    vars: { GREETING: "hi", VERSION: version },
    auth: { public: ["/public/"], scopes: { "hello.read": { description: "read" } } },
  };
  const files: Record<string, string> = { "rootstock.json": JSON.stringify(manifest), "worker/index.js": APP, "worker/data.json": '{"n":1}', ...extra };
  const enc = new TextEncoder();
  const digest = await packageDigest(Object.entries(files).map(([p, c]) => [p, enc.encode(c)] as const));
  return { digest, zip: storedZip(files) };
}

/** A request with its own Host header (fetch() cannot set it, and *.localhost does not resolve here). */
function onHost(host: string, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers: { ...headers, host: host + ":" + port } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

const admin = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: "Bearer " + ADMIN, "content-type": "application/json", ...(init.headers as Record<string, string>) } });

let hostAuth: () => Promise<Record<string, string>>;
/** A request to an app as the host: a fresh admin JWT each time. */
const asHost = async (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { ...(init.headers as Record<string, string>), ...(await hostAuth()) } });

async function upload(version: string) {
  const p = await pkg(version);
  const res = await admin("/v1/apps/com.acme.hello/packages/" + p.digest, { method: "PUT", body: p.zip, headers: { "content-type": "application/vnd.rootstock.package+zip" } });
  return { ...p, res };
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rootstock-"));
  const script = join(dir, "worker.js");
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/bundle.mjs", import.meta.url)), script], { stdio: "inherit" });
  // The gateway and the events door.
  const port = await freePorts(2);
  base = "http://127.0.0.1:" + port;
  events = "http://127.0.0.1:" + (port + 1);
  let config = workerdConfig({
    port,
    dataDir: dir,
    url: base,
    kek: btoa("k".repeat(32)),
    adminKeys: "acme:" + ADMIN,
    operatorKey: OPERATOR,
    workerScript: script,
    configDir: dir,
    // Only requests that send this header have an address; the other tests send none.
    clientIpHeader: "x-test-client",
    rateLimits: JSON.stringify({ failure: { rate: 0.1, burst: 3 } }),
    breaker: JSON.stringify({ strikes: 2, restarts: 2 }),
    appOrigin: `http://{key}.localhost:${port}`,
  });
  // A test-only front door to the events entrypoint, as infra's schedulers would call it.
  config = config.replace(
    "  sockets = [",
    `  sockets = [
    (name = "events", address = "127.0.0.1:${port + 1}", http = (), service = "events-door"),`,
  ).replace(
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
  child = spawn(bin, ["serve", join(dir, "workerd.capnp"), "--experimental"], { stdio: ["ignore", "inherit", "inherit"] });
  await untilReady(child, base + "/");
  hostAuth = await hostCredentials(base, OPERATOR, "acme");
}, 30_000);

afterAll(async () => {
  child?.kill();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("gateway, control and runtime on workerd", () => {
  let first: string;

  it("refuses admin calls without a key", async () => {
    const res = await fetch(base + "/v1/apps/com.acme.hello/deployments");
    expect(res.status).toBe(401);
    expect(res.headers.get("rootstock-request-id")).toBeTruthy();
  });

  it("refuses an address after repeated failed authentications, before checking credentials", async () => {
    const from = (address: string, key: string) => fetch(base + "/v1/apps/com.acme.hello/deployments", { headers: { authorization: "Bearer " + key, "x-test-client": address } });
    for (let i = 0; i < 3; i++) expect((await from("192.0.2.1", "wrong")).status).toBe(401);
    const refused = await from("192.0.2.1", ADMIN);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(((await refused.json()) as { error: { detail: { limit: string } } }).error.detail.limit).toBe("failure");
    expect((await from("192.0.2.2", ADMIN)).status).not.toBe(429);
  });

  it("does not count requests without credentials as failed authentications", async () => {
    const bare = () => fetch(base + "/v1/apps/com.acme.hello/deployments", { method: "OPTIONS", headers: { "x-test-client": "192.0.2.3" } });
    for (let i = 0; i < 5; i++) expect((await bare()).status).toBe(401);
    const res = await fetch(base + "/v1/apps/com.acme.hello/deployments", { headers: { authorization: "Bearer " + ADMIN, "x-test-client": "192.0.2.3" } });
    expect(res.status).not.toBe(429);
  });

  it("answers a malformed path with 400, not 500", async () => {
    expect((await admin("/v1/apps/%E0%A4/secrets")).status).toBe(400);
    expect((await admin("/v1/apps/com.acme.hello/secrets/%E0%A4", { method: "PUT", body: "{}" })).status).toBe(400);
    expect((await admin("/v1/shared/kv/%E0%A4")).status).toBe(404);
  });

  it("uploads a package idempotently and checks its digest", async () => {
    const a = await upload("1.0.0");
    expect(a.res.status).toBe(201);
    const again = await upload("1.0.0");
    expect(again.res.status).toBe(200);
    const bad = await admin("/v1/apps/com.acme.hello/packages/" + "0".repeat(64), { method: "PUT", body: a.zip });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("E_PACKAGE_INVALID");
    const other = await admin("/v1/apps/com.acme.other/packages/" + a.digest, { method: "PUT", body: a.zip });
    expect(other.status).toBe(422);
  });

  it("keeps the catalog to the operator", async () => {
    const p = await pkg("1.0.0");
    const asOperator = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer " + OPERATOR, ...(init.headers as Record<string, string>) } });
    expect((await admin("/v1/catalog/packages")).status).toBe(401);
    expect((await admin("/v1/catalog/packages/" + p.digest, { method: "PUT", body: p.zip })).status).toBe(401);
    expect((await asOperator("/v1/catalog/packages/" + p.digest, { method: "PUT", body: p.zip })).status).toBe(201);
    expect((await asOperator("/v1/catalog/packages/" + p.digest, { method: "PUT", body: p.zip })).status).toBe(200);
    expect((await asOperator("/v1/catalog/packages/" + "0".repeat(64), { method: "PUT", body: p.zip })).status).toBe(422);
    expect((await asOperator("/v1/catalog/packages/" + p.digest, { method: "DELETE" })).status).toBe(405);
    expect((await asOperator("/v1/catalog/packages", { method: "POST" })).status).toBe(405);
    expect((await asOperator("/v1/catalog/packages/" + "1".repeat(64))).status).toBe(404);
    const res = await asOperator("/v1/catalog/packages/" + p.digest);
    expect(res.headers.get("rootstock-package-digest")).toBe(p.digest);
    // A tenant names it with catalog:, and gets an error for a digest the catalog does not have.
    expect((await admin("/v1/apps/com.acme.hello/packages/catalog:" + "1".repeat(64), { method: "PUT" })).status).toBe(404);
    expect((await admin("/v1/apps/com.acme.hello/packages/catalog:nope", { method: "PUT" })).status).toBe(400);
  });

  it("answers 404 for an app that was never deployed", async () => {
    const res = await asHost("/acme/com.acme.hello/whoami");
    expect(res.status).toBe(404);
    expect((await fetch(base + "/nobody/com.acme.hello/whoami")).status).toBe(404);
  });

  it("deploys and runs the app with its principal", async () => {
    const { digest } = await upload("1.0.0");
    const dep = await admin("/v1/apps/com.acme.hello/deployments", { method: "POST", body: JSON.stringify({ digest, expectedActive: null }) });
    expect(dep.status).toBe(201);
    const d = (await dep.json()) as { id: string; status: string };
    expect(d.status).toBe("active");
    first = d.id;

    const res = await asHost("/acme/com.acme.hello/whoami?x=1", { headers: { "rootstock-principal": "forged", cookie: "c=d" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.principal).toMatchObject({ tenantId: "acme", kind: "host", scopes: ["*"] });
    expect(body.principal.requestId).toBe(res.headers.get("rootstock-request-id"));
    expect(body.rs).toEqual({ tenantId: "acme", appId: "com.acme.hello", deployment: { id: first, digest, version: "1.0.0" } });
    expect(body.greeting).toBe("hi");
    expect(body.data).toEqual({ n: 1 });
    expect(new URL(body.url).pathname + new URL(body.url).search).toBe("/whoami?x=1");
    expect(body.headers).not.toContain("authorization");
    expect(body.headers).not.toContain("cookie");
    expect(body.headers).toContain("rootstock-principal");
  });

  it("authenticates, serves public paths and strips cookies", async () => {
    expect((await fetch(base + "/acme/com.acme.hello/whoami")).status).toBe(401);
    // A static admin key opens /v1 only.
    const keyed = await fetch(base + "/acme/com.acme.hello/whoami", { headers: { authorization: "Bearer " + ADMIN } });
    expect(keyed.status).toBe(401);
    expect(((await keyed.json()) as { error: { code: string } }).error.code).toBe("E_UNAUTHENTICATED");
    expect((await fetch(base + "/acme/com.acme.hello/public/ping")).status).toBe(401);
    const grant = await admin("/v1/apps/com.acme.hello/grant", {
      method: "PUT",
      headers: { "if-match": "0" },
      body: JSON.stringify({ app: [{ resource: "public:/public/", access: ["anonymous"] }], delegate: [], offline: false }),
    });
    expect(grant.status, await grant.clone().text()).toBeLessThan(300);
    const res = await fetch(base + "/acme/com.acme.hello/public/ping");
    expect(await res.text()).toBe("pong");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect((await fetch(base + "/acme/com.acme.hello/__rootstock/events/scheduled", { method: "POST" })).status).toBe(404);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("never turns a request into a platform event", async () => {
    const queue = JSON.stringify({ queue: "JOBS", messages: [{ id: "x", body: "retry", attempts: 1, timestamp: 0 }] });
    for (const path of ["//x/__rootstock/events/queue", "/x/__rootstock/events/queue"]) {
      const res = await asHost("/acme/com.acme.hello" + path, { method: "POST", body: queue });
      expect(await res.text(), path).toMatch(/^v1\.0\.0 \//);
    }
    for (const path of ["/%2F__rootstock/events/queue", "//__rootstock/events/queue", "/%5F_rootstock/events/queue", "/__rootstock%2fevents/queue", "///__rootstock//events/queue"]) {
      const res = await asHost("/acme/com.acme.hello" + path, { method: "POST", body: queue });
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain('"ack"');
    }
    for (const path of ["//x/__rootstock/events/queue", "/__rootstock/events/queue"]) {
      const res = await asHost("/acme/com.acme.hello/call?app=com.acme.hello&path=" + encodeURIComponent(path));
      const text = await res.text();
      expect(text, path).not.toContain('"retry"');
      expect(text, path).not.toContain('"ack"');
    }
  });

  it("turns exceptions into errors and denies egress", async () => {
    const boom = await asHost("/acme/com.acme.hello/throw");
    expect(boom.status).toBe(500);
    expect(((await boom.json()) as { error: { detail: { cause: string } } }).error.detail.cause).toBe("boom");
    for (const to of ["http://127.0.0.1:1/", "https://example.com/"]) {
      const net = await asHost("/acme/com.acme.hello/net?to=" + encodeURIComponent(to));
      expect(net.status).toBe(403);
      expect(await net.text()).toContain("E_EGRESS_DENIED");
    }
    const call = await asHost("/acme/com.acme.hello/call?app=com.acme.missing");
    expect(call.status).toBe(404);
  });

  it("calls another app through the gateway", async () => {
    const call = await asHost("/acme/com.acme.hello/call?app=com.acme.hello");
    expect(call.status).toBe(200);
    const body = (await call.json()) as Record<string, any>;
    expect(body.principal).toMatchObject({ kind: "app", appId: "com.acme.hello", chain: ["com.acme.hello"] });
  });

  it("answers CORS preflights on app paths of the gateway's origin, and only there", async () => {
    const ask = { origin: "https://host.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" };
    for (const path of ["/acme/com.acme.hello/whoami", "/nobody/com.acme.none/x"]) {
      const pre = await fetch(base + path, { method: "OPTIONS", headers: ask });
      expect(pre.status, path).toBe(204);
      expect(Object.fromEntries([...pre.headers].filter(([k]) => k.startsWith("access-control-")))).toEqual({
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
      });
    }
    // Answers, errors included, can be read from any origin; credentials are never allowed.
    const ok = await asHost("/acme/com.acme.hello/whoami", { headers: { origin: "https://host.example" } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("*");
    expect(ok.headers.get("access-control-expose-headers")).toBe("*");
    expect(ok.headers.get("access-control-allow-credentials")).toBeNull();
    const refused = await fetch(base + "/acme/com.acme.hello/whoami", { headers: { origin: "https://host.example" } });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("access-control-allow-origin")).toBe("*");
    // Not the admin API, nor an app's own origin (the app decides there).
    const v1 = await fetch(base + "/v1/apps/com.acme.hello/deployments", { method: "OPTIONS", headers: ask });
    expect(v1.status).not.toBe(204);
    expect(v1.headers.get("access-control-allow-origin")).toBeNull();
    expect((await admin("/v1/apps/com.acme.hello/deployments")).headers.get("access-control-allow-origin")).toBeNull();
    // On its own origin the app answers its preflights itself; they reach it as anonymous, without a grant for a public path.
    const own = await onHost((await appOriginKey("acme", "com.acme.hello")) + ".localhost", "/whoami", ask, "OPTIONS");
    expect(own.status).toBe(200);
    expect(JSON.parse(own.body).principal).toMatchObject({ kind: "anonymous", scopes: [] });
    expect(own.headers["access-control-allow-origin"]).toBeUndefined();
    // Any other request without credentials still needs them there.
    expect((await onHost((await appOriginKey("acme", "com.acme.hello")) + ".localhost", "/whoami", { origin: "https://host.example" }, "OPTIONS")).status).toBe(401);
    // The gateway's own preflights are no requests of the app's: only those on its origin are in its log.
    await new Promise((r) => setTimeout(r, 500));
    const log = (await (await admin("/v1/apps/com.acme.hello/logs?type=request&limit=1000")).json()) as { items: { method: string; path: string }[] };
    expect(log.items.filter((e) => e.method === "OPTIONS")).toEqual([
      expect.objectContaining({ path: "/whoami", status: 200, principal: "anonymous" }),
      expect.objectContaining({ path: "/whoami", status: 401 }),
    ]);
  });

  it("calls the host with a bearer token and never follows its redirects", async () => {
    const seen: { path: string; auth: string | undefined }[] = [];
    const server = createServer((req, res) => {
      seen.push({ path: req.url ?? "", auth: req.headers.authorization });
      if (req.url === "/api/hello") res.end("hello");
      else res.writeHead(302, { location: "http://localhost:" + (server.address() as AddressInfo).port + "/elsewhere" }).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const operator = createOperatorClient({ url: base, operatorKey: OPERATOR });
    const tenant = await operator.getTenant("acme");
    try {
      await operator.putTenant("acme", { issuer: tenant.issuer, jwks: tenant.jwks, hostUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api" });
      const hello = await (await asHost("/acme/com.acme.hello/host?path=/hello")).json();
      expect(hello).toMatchObject({ status: 200, body: "hello" });
      const moved = await (await asHost("/acme/com.acme.hello/host?path=/moved")).json();
      expect(moved).toMatchObject({ status: 302, location: expect.stringContaining("/elsewhere") });
      expect(seen.map((s) => s.path)).toEqual(["/api/hello", "/api/moved"]);
      expect(seen.every((s) => s.auth?.startsWith("Bearer "))).toBe(true);
    } finally {
      await operator.putTenant("acme", { issuer: tenant.issuer, jwks: tenant.jwks });
      server.close();
    }
  });

  it("lets the tenant set an app's rate limits within the operator's ceiling", async () => {
    const limits = "/v1/apps/com.acme.hello/rate-limits";
    const ceiling = base + "/v1/tenants/acme/apps/com.acme.hello/rate-limit-ceiling";
    const operator = (method: string, body?: unknown) =>
      fetch(ceiling, { method, headers: { authorization: "Bearer " + OPERATOR, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect(await (await admin(limits)).json()).toMatchObject({ appId: "com.acme.hello", overrides: {}, limits: { app: { ratePerSecond: 100, burst: 200 } }, ceiling: { app: { ratePerSecond: 100, burst: 200 } } });
    // Above the platform's ceiling (by default, its limits) until the operator raises it for the app.
    const above = await admin(limits, { method: "PUT", body: JSON.stringify({ app: { ratePerSecond: 300, burst: 600 } }) });
    expect(above.status).toBe(400);
    expect(await above.json()).toMatchObject({ error: { code: "E_REQUEST_INVALID", detail: { name: "app", ceiling: { ratePerSecond: 100, burst: 200 } } } });
    expect((await operator("PUT", { app: { ratePerSecond: 1000, burst: 2000 } })).status).toBe(200);
    expect(await (await admin(limits, { method: "PUT", body: JSON.stringify({ app: { ratePerSecond: 300, burst: 600 } }) })).json()).toMatchObject({ limits: { app: { ratePerSecond: 300, burst: 600 } } });
    // Lower than the default: the app's total takes effect at once.
    expect((await admin(limits, { method: "PUT", body: JSON.stringify({ app: { ratePerSecond: 1, burst: 2 } }) })).status).toBe(200);
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await asHost("/acme/com.acme.hello/")).status);
    expect(statuses).toEqual([200, 200, 429]);
    expect((await admin(limits, { method: "PUT", body: JSON.stringify({ token: { ratePerSecond: 1, burst: 1 } }) })).status).toBe(400);
    expect(await (await admin(limits, { method: "DELETE" })).json()).toMatchObject({ overrides: {}, limits: { app: { ratePerSecond: 100, burst: 200 } }, ceiling: { app: { ratePerSecond: 1000, burst: 2000 } } });
    expect(await (await operator("DELETE")).json()).toMatchObject({ ceiling: { app: { ratePerSecond: 100, burst: 200 } } });
    expect((await admin("/v1/apps/com.acme.never/rate-limits")).status).toBe(404);
    const audit = (await (await admin("/v1/audit?appId=com.acme.hello")).json()) as { items: { action: string; actor: { kind: string } }[] };
    expect(audit.items.filter((e) => e.action.startsWith("rate-limits.")).map((e) => e.action + " " + e.actor.kind)).toEqual([
      "rate-limits.ceiling.put operator",
      "rate-limits.put admin-key",
      "rate-limits.put admin-key",
      "rate-limits.delete admin-key",
      "rate-limits.ceiling.delete operator",
    ]);
    await new Promise((r) => setTimeout(r, 100));
  });

  it("serves an app on its own origin: every path, __Host- cookies, no sandbox", async () => {
    const host = (await appOriginKey("acme", "com.acme.hello")) + ".localhost";
    // An admin JWT is single use.
    const auth = async (extra: Record<string, string> = {}) => ({ ...(await hostAuth()), ...extra });
    const who = await onHost(host, "/whoami", await auth());
    expect(who.status, who.body).toBe(200);
    expect(new URL(JSON.parse(who.body).url).host).toBe(host + ":" + new URL(base).port);
    // Platform paths are the app's on its origin.
    expect((await onHost(host, "/v1/apps/com.acme.hello/deployments", await auth())).body).toBe("v1.0.0 /v1/apps/com.acme.hello/deployments");
    const c = await onHost(host, "/cookies", await auth({ cookie: "__Host-s=1; wide=2; __Host-t=3" }));
    expect(c.body).toBe("__Host-s=1; __Host-t=3");
    expect(c.headers["set-cookie"]).toEqual(["__Host-s=1; Secure; Path=/; HttpOnly"]);
    expect(c.headers["content-security-policy"]).toBeUndefined();
    expect(c.headers["x-content-type-options"]).toBe("nosniff");
    // The same app on the gateway's origin is still sandboxed, without cookies.
    const shared = await fetch(base + "/acme/com.acme.hello/cookies", { headers: await auth({ cookie: "__Host-s=1" }) });
    expect(await shared.text()).toBe("");
    expect(shared.headers.get("set-cookie")).toBeNull();
    expect(shared.headers.get("content-security-policy")).toBe("sandbox");
    // A key of no app, and names that are not app origins.
    const unknown = await onHost((await appOriginKey("acme", "com.acme.none")) + ".localhost", "/whoami", await auth());
    expect(unknown.status).toBe(404);
    expect(JSON.parse(unknown.body).error.code).toBe("E_NOT_FOUND");
    expect((await onHost((await appOriginKey("nobody", "com.acme.hello")) + ".localhost", "/", await auth())).status).toBe(404);
    expect((await onHost("www.localhost", "/", await auth())).status).toBe(404);
    expect(JSON.parse((await onHost("localhost", "/", await auth())).body)).toEqual({ rootstock: 1 });
  });

  it("switches deployments, guards concurrent deploys and rolls back", async () => {
    const v2 = await upload("2.0.0");
    const stale = await admin("/v1/apps/com.acme.hello/deployments", { method: "POST", body: JSON.stringify({ digest: v2.digest, expectedActive: "dnope" }) });
    expect(stale.status).toBe(409);
    const dep = await admin("/v1/apps/com.acme.hello/deployments", { method: "POST", body: JSON.stringify({ digest: v2.digest, expectedActive: first }) });
    expect(dep.status).toBe(201);
    expect(await (await asHost("/acme/com.acme.hello/x")).text()).toBe("v2.0.0 /x");

    const back = await admin("/v1/apps/com.acme.hello/rollback", { method: "POST", body: JSON.stringify({ to: first }) });
    expect(back.status).toBe(201);
    expect(await (await asHost("/acme/com.acme.hello/x")).text()).toBe("v1.0.0 /x");

    const history = (await (await admin("/v1/apps/com.acme.hello/deployments")).json()) as { active: string; items: { id: string; status: string }[] };
    expect(history.items.map((d) => d.status)).toEqual(["active", "superseded", "superseded"]);
    expect(history.active).toBe(history.items[0]!.id);
  });

  it("describes the active deployment", async () => {
    const res = await admin("/v1/apps/com.acme.hello/describe");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ appId: "com.acme.hello", version: "1.0.0", public: ["/public/"] });
  });

  it("delivers platform events to scheduled() and queue()", async () => {
    const deliver = (event: unknown) =>
      fetch(events, { method: "POST", body: JSON.stringify({ tenantId: "acme", appId: "com.acme.hello", event }) }).then((r) => r.json() as Promise<Record<string, any>>);
    expect(await deliver({ type: "scheduled", event: { name: "ok", cron: "* * * * *", scheduledTime: 0, attempt: 1 } })).toEqual({ status: 204 });
    expect((await deliver({ type: "scheduled", event: { name: "fail", cron: "* * * * *", scheduledTime: 0, attempt: 1 } })).status).toBe(500);
    const messages = ["plain", "retry", "ack"].map((body, i) => ({ id: "m" + i, body, attempts: 1, timestamp: 0 }));
    expect(await deliver({ type: "queue", event: { queue: "JOBS", messages } })).toEqual({ status: 200, result: { ack: ["m0", "m2"], retry: [{ id: "m1", delaySeconds: 5 }] } });
    const failing = await deliver({ type: "queue", event: { queue: "JOBS", messages: [...messages, { id: "m3", body: "throw", attempts: 1, timestamp: 0 }] } });
    expect(failing.status).toBe(500);
    expect(failing.result.ack).toEqual(["m2"]);
    expect(await fetch(events, { method: "POST", body: JSON.stringify({ tenantId: "acme", appId: "com.acme.none", event: { type: "scheduled", event: {} } }) }).then((r) => r.json())).toMatchObject({ status: 0 });
  });

  it("runs migrations before switching and gives the app its SQL database", async () => {
    const worker = `export default { async fetch(request, env) {
      await env.DB.prepare("INSERT INTO notes (text) VALUES (?)").bind(new URL(request.url).pathname).run();
      const { results } = await env.DB.prepare("SELECT text FROM notes ORDER BY id").all();
      return Response.json({ results, kinds: Object.keys(env).sort() });
    } };`;
    const files: Record<string, string> = {
      "rootstock.json": JSON.stringify({ rootstock: 1, id: "com.acme.db", version: "1.0.0", compatibilityDate: "2026-12-01", resources: { DB: { type: "sql" } } }),
      "worker/index.js": worker,
      "migrations/0001_init.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL);",
    };
    const enc = new TextEncoder();
    const digest = await packageDigest(Object.entries(files).map(([p, c]) => [p, enc.encode(c)] as const));
    expect((await admin("/v1/apps/com.acme.db/packages/" + digest, { method: "PUT", body: storedZip(files) })).status).toBe(201);
    const dep = await admin("/v1/apps/com.acme.db/deployments", { method: "POST", body: JSON.stringify({ digest }) });
    expect(dep.status, await dep.clone().text()).toBe(201);
    expect(((await dep.json()) as { schemaVersion: number }).schemaVersion).toBe(1);
    await asHost("/acme/com.acme.db/a");
    const res = await asHost("/acme/com.acme.db/b");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { text: string }[]; kinds: string[] };
    // The smoke check reached fetch() first: the app has no health() handler.
    expect(body.results.map((r) => r.text)).toEqual(["/__rootstock/events/health", "/a", "/b"]);
    expect(body.kinds).toEqual(["DB", "RS"]);

    // A failing migration leaves the active deployment as it was.
    const broken = { ...files, "migrations/0002_bad.sql": "CREATE TABLE oops (" };
    const d2 = await packageDigest(Object.entries(broken).map(([p, c]) => [p, enc.encode(c)] as const));
    await admin("/v1/apps/com.acme.db/packages/" + d2, { method: "PUT", body: storedZip(broken) });
    const failed = await admin("/v1/apps/com.acme.db/deployments", { method: "POST", body: JSON.stringify({ digest: d2 }) });
    expect(failed.status).toBe(422);
    expect(((await failed.json()) as { error: { code: string } }).error.code).toBe("E_MIGRATION_FAILED");
    const history = (await (await admin("/v1/apps/com.acme.db/deployments")).json()) as { items: { status: string; digest: string }[] };
    expect(history.items.map((d) => d.status)).toEqual(["failed", "active"]);
  });

  it("keeps a package's source out of its modules, and serves it", async () => {
    const enc = new TextEncoder();
    const source: Record<string, string> = {
      // Neither is loaded: a module that throws, and JSON with comments.
      "source/server/index.js": "throw new Error('the source was loaded');",
      "source/tsconfig.json": "{ // comments\n}",
    };
    const entries = (files: Record<string, string>) => Object.entries(files).map(([p, c]) => [p, enc.encode(c)] as const);
    const digestOfSource = (await sourceDigest(entries(source)))!;
    const manifest = (provenance: unknown) => JSON.stringify({ rootstock: 1, id: "com.acme.src", version: "1.0.0", compatibilityDate: "2026-12-01", provenance });
    const put = async (files: Record<string, string>) => {
      const digest = await packageDigest(entries(files));
      return { digest, res: await admin("/v1/apps/com.acme.src/packages/" + digest, { method: "PUT", body: storedZip(files) }) };
    };

    const wrong = await put({ "rootstock.json": manifest({ source: { digest: "0".repeat(64) } }), "worker/index.js": "export default { fetch: () => new Response('ok') };", ...source });
    expect(wrong.res.status).toBe(422);
    expect(await wrong.res.json()).toMatchObject({ error: { code: "E_PACKAGE_INVALID", detail: { actual: digestOfSource } } });

    const provenance = { source: { digest: digestOfSource, url: "https://git.example.com/src@abc" }, builder: "test" };
    const files = { "rootstock.json": manifest(provenance), "worker/index.js": "export default { fetch: () => new Response('ok') };", ...source };
    const ok = await put(files);
    expect(ok.res.status).toBe(201);
    const dep = await admin("/v1/apps/com.acme.src/deployments", { method: "POST", body: JSON.stringify({ digest: ok.digest }) });
    expect(dep.status, await dep.clone().text()).toBe(201);
    expect(await (await asHost("/acme/com.acme.src/")).text()).toBe("ok");
    expect(await (await admin("/v1/apps/com.acme.src/describe")).json()).toMatchObject({ provenance });

    for (const which of [ok.digest, "active"]) {
      const res = await admin("/v1/apps/com.acme.src/packages/" + which + "/source");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/zip");
      expect(res.headers.get("rootstock-package-digest")).toBe(ok.digest);
      expect(res.headers.get("rootstock-source-digest")).toBe(digestOfSource);
      const zip = await readZip(new Uint8Array(await res.arrayBuffer()), { maxEntries: 10, maxBytes: 1 << 20 });
      expect([...zip.keys()]).toEqual(["server/index.js", "tsconfig.json"]);
      expect(new TextDecoder().decode(zip.get("tsconfig.json"))).toBe(source["source/tsconfig.json"]);
    }
    expect((await admin("/v1/apps/com.acme.other/packages/" + ok.digest + "/source")).status).toBe(404);
    expect((await admin("/v1/apps/com.acme.src/packages/" + ok.digest + "/source", { method: "PUT" })).status).toBe(405);

    // Without source/ files, provenance names source kept elsewhere; there is nothing to download.
    const bare = await put({ "rootstock.json": manifest({ source: { digest: "1".repeat(64), url: "https://git.example.com/src@def" } }), "worker/index.js": "export default {};" });
    expect(bare.res.status).toBe(201);
    const none = await admin("/v1/apps/com.acme.src/packages/" + bare.digest + "/source");
    expect(none.status).toBe(404);
    expect(((await none.json()) as { error: { code: string } }).error.code).toBe("E_NOT_FOUND");
  });

  it("refuses a deployment whose required secrets are not set, before migrating", async () => {
    const files: Record<string, string> = {
      "rootstock.json": JSON.stringify({ rootstock: 1, id: "com.acme.secret", version: "1.0.0", compatibilityDate: "2026-12-01", resources: { DB: { type: "sql" } }, secrets: [{ name: "API_KEY", required: true }] }),
      "worker/index.js": "export default { fetch: (r, env) => new Response(env.API_KEY) };",
      "migrations/0001_init.sql": "CREATE TABLE t (id INTEGER PRIMARY KEY);",
    };
    const enc = new TextEncoder();
    const digest = await packageDigest(Object.entries(files).map(([p, c]) => [p, enc.encode(c)] as const));
    expect((await admin("/v1/apps/com.acme.secret/packages/" + digest, { method: "PUT", body: storedZip(files) })).status).toBe(201);
    const refused = await admin("/v1/apps/com.acme.secret/deployments", { method: "POST", body: JSON.stringify({ digest }) });
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("E_SECRET_MISSING");
    const history = (await (await admin("/v1/apps/com.acme.secret/deployments")).json()) as { items: unknown[] };
    expect(history.items).toEqual([]);
    const put = await admin("/v1/apps/com.acme.secret/secrets/API_KEY", { method: "PUT", body: JSON.stringify({ value: "k" }) });
    expect(put.ok, await put.text()).toBe(true);
    const dep = await admin("/v1/apps/com.acme.secret/deployments", { method: "POST", body: JSON.stringify({ digest }) });
    expect(dep.status, await dep.clone().text()).toBe(201);
    expect(((await dep.json()) as { schemaVersion: number }).schemaVersion).toBe(1);
    expect(await (await asHost("/acme/com.acme.secret/")).text()).toBe("k");
  });

  it("suspends an app after repeated limit errors or restarts, until it is resumed or redeployed", async () => {
    const state = async () => (await (await admin("/v1/apps/com.acme.hello/suspension")).json()) as Record<string, any>;
    expect(await state()).toEqual({ appId: "com.acme.hello", suspended: null, strikes: [] });

    const limit = await asHost("/acme/com.acme.hello/limit");
    expect(limit.status).toBe(503);
    expect(((await limit.json()) as { error: { code: string } }).error.code).toBe("E_LIMIT_EXCEEDED");
    expect(limit.headers.has("rootstock-limit-exceeded")).toBe(false);
    const one = await state();
    expect(one.suspended).toBeNull();
    expect(one.strikes).toMatchObject([{ kind: "limit", cause: "Too many subrequests.", requestId: limit.headers.get("rootstock-request-id") }]);

    // The second strike within the window reaches the threshold (2 in this config).
    await (await asHost("/acme/com.acme.hello/limit")).body?.cancel();
    const two = await state();
    expect(two.suspended).toMatchObject({ reason: { kind: "limit", strikes: 2, windowMs: 300_000 } });
    const audit = (await (await admin("/v1/audit?action=app.suspend")).json()) as { items: Record<string, unknown>[] };
    expect(audit.items).toMatchObject([{ action: "app.suspend", actor: { kind: "platform" }, appId: "com.acme.hello", detail: { deployment: two.suspended.deployment, kind: "limit", strikes: 2 } }]);
    const refused = await asHost("/acme/com.acme.hello/x");
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { error: { code: string; detail: Record<string, unknown> } }).error).toMatchObject({ code: "E_APP_SUSPENDED", detail: { appId: "com.acme.hello" } });
    // App → App calls and platform events are refused too.
    const call = await asHost("/acme/com.acme.hello/call?app=com.acme.hello");
    expect(call.status).toBe(503);
    const event = await fetch(events, { method: "POST", body: JSON.stringify({ tenantId: "acme", appId: "com.acme.hello", event: { type: "scheduled", event: { name: "ok", cron: "* * * * *", scheduledTime: 0, attempt: 1 } } }) });
    expect(await event.json()).toMatchObject({ status: 0 });

    expect((await admin("/v1/apps/com.acme.hello/suspension", { method: "DELETE" })).status).toBe(204);
    expect(await state()).toEqual({ appId: "com.acme.hello", suspended: null, strikes: [] });
    expect((await asHost("/acme/com.acme.hello/x")).status).toBe(200);

    // Restarts the watchdog attributes come through the operator API and count on their own.
    const strike = (body: unknown, key = OPERATOR) =>
      fetch(base + "/v1/tenants/acme/apps/com.acme.hello/strikes", { method: "POST", body: JSON.stringify(body), headers: { authorization: "Bearer " + key, "content-type": "application/json" } });
    expect((await strike({ kind: "restart" }, ADMIN)).status).toBe(401);
    expect((await strike({ kind: "nope" })).status).toBe(400);
    expect((await strike({ kind: "restart", deployment: "dnope" })).status).toBe(409);
    await (await asHost("/acme/com.acme.hello/limit")).body?.cancel();
    const r1 = (await (await strike({ kind: "restart", cause: "workerd stopped answering" })).json()) as Record<string, any>;
    expect(r1.suspended).toBeNull();
    expect(r1.strikes.map((s: { kind: string }) => s.kind)).toEqual(["limit", "restart"]);
    const r2 = (await (await strike({ kind: "restart" })).json()) as Record<string, any>;
    expect(r2.suspended).toMatchObject({ reason: { kind: "restart", strikes: 2, windowMs: 3_600_000 } });
    expect((await asHost("/acme/com.acme.hello/x")).status).toBe(503);

    // A new deployment (here a rollback to the active package) starts with a clean record.
    const active = ((await (await admin("/v1/apps/com.acme.hello/deployments")).json()) as { active: string }).active;
    expect((await admin("/v1/apps/com.acme.hello/rollback", { method: "POST", body: JSON.stringify({ to: active }) })).status).toBe(201);
    expect(await state()).toEqual({ appId: "com.acme.hello", suspended: null, strikes: [] });
    expect((await asHost("/acme/com.acme.hello/x")).status).toBe(200);
  });

  it("uninstalls", async () => {
    expect((await admin("/v1/apps/com.acme.hello", { method: "DELETE" })).status).toBe(204);
    await new Promise((r) => setTimeout(r, 1100));
    expect((await asHost("/acme/com.acme.hello/x")).status).toBe(503);
  });

  it("counts an invocation's subrequests against limits.subrequests, as Cloudflare does", async () => {
    const p = await pkg("5.0.0", {}, { limits: { subrequests: 4 } });
    expect((await admin("/v1/apps/com.acme.hello/packages/" + p.digest, { method: "PUT", body: p.zip, headers: { "content-type": "application/vnd.rootstock.package+zip" } })).status).toBe(201);
    const dep = await admin("/v1/apps/com.acme.hello/deployments", { method: "POST", body: JSON.stringify({ digest: p.digest }) });
    expect(((await dep.json()) as { status: string }).status).toBe("active");
    // Each request has its own count.
    for (let i = 0; i < 2; i++) expect(await (await asHost("/acme/com.acme.hello/many?n=4")).text()).toBe("made 4");
    const over = await asHost("/acme/com.acme.hello/many?n=5");
    expect(over.status).toBe(503);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe("E_LIMIT_EXCEEDED");
  });
});
