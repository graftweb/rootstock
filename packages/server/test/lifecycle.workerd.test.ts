/// <reference types="node" />
/*
 * The data lifecycle in a real workerd process: purge on request and after the retention period,
 * user purges, and the deletion of a tenant with its apps' data.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateSigningKey, importSigningKey, signAdminJwt } from "@graftweb/rootstock-host";
import { packageDigest } from "@graftweb/rootstock-protocol";
import { workerdConfig, workerdDirectories } from "../src/workerd.js";
import { storedZip } from "./helpers/zip.js";

const KEY = "test-admin-key";
const OPERATOR = "test-operator-key";

interface Server {
  dir: string;
  base: string;
  child: ChildProcess;
}

/** A tenant's key pair: the host calls its apps with admin JWTs (a static admin key opens /v1 only). */
async function hostKey() {
  const { publicJwk, privateJwk } = await generateSigningKey();
  return { publicJwk, key: await importSigningKey(privateJwk) };
}

async function registerHost(server: Server, tenantId: string, publicJwk: JsonWebKey): Promise<Response> {
  return fetch(server.base + "/v1/tenants/" + tenantId, {
    method: "PUT",
    headers: { authorization: "Bearer " + OPERATOR, "content-type": "application/json" },
    body: JSON.stringify({ issuer: "https://" + tenantId + ".example", jwks: { keys: [publicJwk] } }),
  });
}

let script: string;
let scriptDir: string;
const servers: Server[] = [];

async function start(retentionDays?: string): Promise<Server> {
  const dir = await mkdtemp(join(tmpdir(), "rootstock-life-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = "http://127.0.0.1:" + port;
  const config = workerdConfig({
    port,
    dataDir: dir,
    url: base,
    kek: btoa("k".repeat(32)),
    adminKeys: "acme:" + KEY + ",beta:" + KEY + "-beta",
    operatorKey: OPERATOR,
    workerScript: script,
    configDir: dir,
    ...(retentionDays !== undefined ? { retentionDays } : {}),
  });
  for (const d of workerdDirectories({ dataDir: dir })) await mkdir(d, { recursive: true });
  await writeFile(join(dir, "workerd.capnp"), config);
  const workerd = "workerd";
  const bin = ((await import(workerd)) as { default: string }).default;
  const child = spawn(bin, ["serve", join(dir, "workerd.capnp"), "--experimental"], { stdio: ["ignore", "inherit", "inherit"] });
  const server = { dir, base, child };
  servers.push(server);
  // Up to 30 s: the whole suite starts many workerd processes at once.
  for (let i = 0; i < 300; i++) {
    if (await fetch(base + "/").then((r) => r.ok, () => false)) return server;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("workerd did not start");
}

beforeAll(async () => {
  scriptDir = await mkdtemp(join(tmpdir(), "rootstock-life-worker-"));
  script = join(scriptDir, "worker.js");
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/bundle.mjs", import.meta.url)), script], { stdio: "inherit" });
}, 30_000);

afterAll(async () => {
  for (const s of servers) {
    // Purges may still be writing to the data directory: wait for the exit before removing it.
    const exited = s.child.exitCode !== null ? Promise.resolve() : new Promise((resolve) => s.child.once("exit", resolve));
    s.child.kill();
    await exited;
    await rm(s.dir, { recursive: true, force: true });
  }
  if (scriptDir) await rm(scriptDir, { recursive: true, force: true });
});

const WORKER = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const user = url.searchParams.get("user") ?? "u1";
    if (url.pathname === "/write") {
      await env.DB.prepare("INSERT INTO notes (user, text) VALUES (?, ?)").bind(user, "hello").run();
      if (env.KV) await env.KV.put("k-" + user, "v");
      if (env.FILES) await env.FILES.put("f-" + user, "contents of " + user);
      if (env.JOBS) await env.JOBS.send({ user }, { delaySeconds: 3600 });
      if (env.SHARED) await env.SHARED.put("s-" + user, "v");
      return new Response("ok");
    }
    if (url.pathname === "/read") {
      const { results } = await env.DB.prepare("SELECT user FROM notes ORDER BY id").all();
      return Response.json({
        notes: results.map((r) => r.user),
        kv: env.KV ? (await env.KV.list()).keys.map((k) => k.name) : null,
        files: env.FILES ? (await env.FILES.list()).objects.map((o) => o.key) : null,
        shared: env.SHARED ? (await env.SHARED.list()).keys.map((k) => k.name) : null,
      });
    }
    return new Response("not found", { status: 404 });
  },
  async purgeUser(event, env) {
    if (event.userId === "boom") throw new Error("cannot purge");
    await env.DB.prepare("DELETE FROM notes WHERE user = ?").bind(event.userId).run();
  },
};`;

const MIGRATION = "CREATE TABLE notes (id INTEGER PRIMARY KEY, user TEXT NOT NULL, text TEXT NOT NULL);";

type Resources = Record<string, Record<string, unknown>>;
const FULL: Resources = { DB: { type: "sql" }, KV: { type: "kv" }, FILES: { type: "blob" }, JOBS: { type: "queue" } };

function client(server: Server, host: Awaited<ReturnType<typeof hostKey>>, tenant = "acme", key = KEY) {
  const admin = (path: string, init: RequestInit = {}) =>
    fetch(server.base + path, { ...init, headers: { authorization: "Bearer " + key, "content-type": "application/json", ...(init.headers as Record<string, string>) } });
  async function deploy(appId: string, resources: Resources, worker = WORKER) {
    const files: Record<string, string> = {
      "rootstock.json": JSON.stringify({ rootstock: 1, id: appId, version: "1.0.0", compatibilityDate: "2026-12-01", resources }),
      "worker/index.js": worker,
      "migrations/0001_init.sql": MIGRATION,
    };
    const enc = new TextEncoder();
    const digest = await packageDigest(Object.entries(files).map(([p, c]) => [p, enc.encode(c)] as const));
    const up = await admin("/v1/apps/" + appId + "/packages/" + digest, { method: "PUT", body: storedZip(files) });
    expect(up.ok, await up.clone().text()).toBe(true);
    const dep = await admin("/v1/apps/" + appId + "/deployments", { method: "POST", body: JSON.stringify({ digest }) });
    expect(dep.status, await dep.clone().text()).toBe(201);
    // The active pointer is cached for a second per isolate.
    await new Promise((r) => setTimeout(r, 1100));
  }
  const app = async (appId: string, path: string) =>
    fetch(server.base + "/" + tenant + "/" + appId + path, { headers: { authorization: "Bearer " + (await signAdminJwt(host.key, { tenantId: tenant, url: server.base })) } });
  const read = async (appId: string) => {
    const res = await app(appId, "/read");
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as { notes: string[]; kv: string[] | null; files: string[] | null; shared: string[] | null };
  };
  const write = async (appId: string, user = "u1") => expect(await (await app(appId, "/write?user=" + user)).text()).toBe("ok");
  return { admin, deploy, read, write };
}

async function files(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) if (entry.isFile()) out.push(join(entry.parentPath, entry.name).slice(dir.length + 1));
  return out;
}

async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 250));
  }
}

describe("data lifecycle on workerd", () => {
  let server: Server;
  let acme: Awaited<ReturnType<typeof hostKey>>;
  beforeAll(async () => {
    server = await start();
    acme = await hostKey();
    expect((await registerHost(server, "acme", acme.publicJwk)).status).toBe(200);
  }, 60_000);

  it("keeps data on uninstall and purges every resource any deployment declared on request", { timeout: 60_000 }, async () => {
    const c = client(server, acme);
    await c.deploy("com.acme.life", FULL);
    await c.write("com.acme.life");
    expect(await c.read("com.acme.life")).toEqual({ notes: ["u1"], kv: ["k-u1"], files: ["f-u1"], shared: null });
    // Blob contents sit under the tenant's prefix.
    const blobs = join(server.dir, "blobs");
    expect((await files(blobs)).every((f) => f.startsWith("c/acme/"))).toBe(true);
    expect(await files(blobs)).toHaveLength(1);

    // A later deployment drops KV, FILES and JOBS; their data still belongs to the app.
    await c.deploy("com.acme.life", { DB: { type: "sql" } });
    const refused = await c.admin("/v1/apps/com.acme.life/data", { method: "DELETE" });
    expect(refused.status).toBe(409);

    const logs = async () => ((await (await c.admin("/v1/apps/com.acme.life/logs")).json()) as { items: unknown[] }).items.length;
    expect(await eventually(logs, (n) => n > 0)).toBeGreaterThan(0);
    expect((await c.admin("/v1/apps/com.acme.life", { method: "DELETE" })).status).toBe(204);
    const status = (await (await c.admin("/v1/apps/com.acme.life/data")).json()) as { installed: boolean; purgeAt: number; purging: boolean };
    expect(status).toMatchObject({ appId: "com.acme.life", installed: false, purging: false });
    expect(status.purgeAt).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    const purge = await c.admin("/v1/apps/com.acme.life/data", { method: "DELETE" });
    expect(purge.status, await purge.clone().text()).toBe(200);
    const purged = (await purge.json()) as { resources: { type: string; binding: string }[]; purgedAt: number };
    expect(purged.resources).toEqual([
      { type: "blob", binding: "FILES" },
      { type: "kv", binding: "KV" },
      { type: "queue", binding: "JOBS" },
      { type: "sql", binding: "DB" },
    ]);
    expect(await eventually(() => files(blobs), (f) => f.length === 0)).toEqual([]);
    expect(await logs()).toBe(0);
    const after = (await (await c.admin("/v1/apps/com.acme.life/data")).json()) as Record<string, unknown>;
    expect(after.purgedAt).toBe(purged.purgedAt);
    expect(after.purgeAt).toBeUndefined();

    // Installed again, the app starts from nothing: migrations run on an empty database.
    await c.deploy("com.acme.life", FULL);
    expect(await c.read("com.acme.life")).toEqual({ notes: [], kv: [], files: [], shared: null });
    const queues = ((await (await c.admin("/v1/apps/com.acme.life/queues")).json()) as { items: { backlog: number }[] }).items;
    expect(queues[0]!.backlog).toBe(0);
    expect((await c.admin("/v1/apps/com.acme.never/data", { method: "DELETE" })).status).toBe(404);
  });

  it("asks each installed app to purge a user's data", { timeout: 60_000 }, async () => {
    const c = client(server, acme);
    await c.deploy("com.acme.users", { DB: { type: "sql" } });
    await c.deploy("com.acme.plain", { DB: { type: "sql" } }, WORKER.replace("async purgeUser(", "async notPurgeUser("));
    for (const user of ["u1", "u2"]) {
      await c.write("com.acme.users", user);
      await c.write("com.acme.plain", user);
    }
    const res = await c.admin("/v1/users/u1/purge", { method: "POST", body: JSON.stringify({ apps: ["com.acme.users", "com.acme.plain", "com.acme.gone"] }) });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({
      userId: "u1",
      apps: [
        { appId: "com.acme.users", status: "purged" },
        { appId: "com.acme.plain", status: "unsupported" },
        { appId: "com.acme.gone", status: "failed", error: "the app has no active deployment" },
      ],
    });
    expect((await c.read("com.acme.users")).notes).toEqual(["u2"]);
    expect((await c.read("com.acme.plain")).notes).toEqual(["u1", "u2"]);
    const failed = (await (await c.admin("/v1/users/boom/purge", { method: "POST" })).json()) as { apps: { appId: string; status: string; error?: string }[] };
    expect(failed.apps.find((a) => a.appId === "com.acme.users")).toMatchObject({ status: "failed" });
    expect(failed.apps.find((a) => a.appId === "com.acme.users")!.error).toContain("cannot purge");
  });

  it("deletes a tenant's apps, data and shared resources with the tenant", { timeout: 60_000 }, async () => {
    const op = (path: string, init: RequestInit = {}) => fetch(server.base + path, { ...init, headers: { authorization: "Bearer " + OPERATOR, "content-type": "application/json" } });
    const beta = await hostKey();
    const register = () => registerHost(server, "beta", beta.publicJwk);
    expect((await register()).status).toBe(200);
    const c = client(server, beta, "beta", KEY + "-beta");
    const resources: Resources = { ...FULL, SHARED: { type: "kv", shared: "beta.crm/contacts", access: "rw" } };
    const grant = () =>
      c.admin("/v1/apps/com.beta.app/grant", { method: "PUT", body: JSON.stringify({ app: [{ resource: "infra:kv:beta.crm/contacts", access: ["r", "w"] }], delegate: [] }) });
    expect((await grant()).ok).toBe(true);
    await c.deploy("com.beta.app", resources);
    await c.write("com.beta.app");
    await new Promise((r) => setTimeout(r, 5500)); // the grant is cached for up to 5 s
    await c.write("com.beta.app");
    expect(await c.read("com.beta.app")).toEqual({ notes: ["u1", "u1"], kv: ["k-u1"], files: ["f-u1"], shared: ["s-u1"] });
    // The first write's content is replaced, and only collected a minute later.
    expect((await files(join(server.dir, "blobs", "c", "beta"))).length).toBe(2);

    expect((await op("/v1/tenants/beta", { method: "DELETE" })).status).toBe(204);
    // The apps stop at once: no request reaches them, and the registry has no active deployment.
    const after = await fetch(server.base + "/beta/com.beta.app/read", { headers: { authorization: "Bearer " + (await signAdminJwt(beta.key, { tenantId: "beta", url: server.base })) } });
    expect(after.status).not.toBe(200);
    expect(((await (await c.admin("/v1/apps/com.beta.app/data")).json()) as { installed?: boolean }).installed).not.toBe(true);
    await eventually(
      async () => ((await (await c.admin("/v1/apps/com.beta.app/deployments")).json()) as { deployments: unknown[] }).deployments.length,
      (n) => n === 0,
    );
    expect(await eventually(() => files(join(server.dir, "blobs", "c", "beta")), (f) => f.length === 0)).toEqual([]);

    // The same tenant id, registered again, starts empty.
    expect((await register()).status).toBe(200);
    expect((await grant()).ok).toBe(true);
    await c.deploy("com.beta.app", resources);
    expect(await c.read("com.beta.app")).toEqual({ notes: [], kv: [], files: [], shared: [] });
  });
});

describe("retention on workerd", () => {
  let server: Server;
  let acme: Awaited<ReturnType<typeof hostKey>>;
  beforeAll(async () => {
    server = await start(String(3 / 86_400)); // three seconds
    acme = await hostKey();
    expect((await registerHost(server, "acme", acme.publicJwk)).status).toBe(200);
  }, 60_000);

  it("purges an uninstalled app's data when the retention period ends, unless it was installed again", { timeout: 60_000 }, async () => {
    const c = client(server, acme);
    await c.deploy("com.acme.short", FULL);
    await c.write("com.acme.short");
    await c.deploy("com.acme.back", FULL);
    await c.write("com.acme.back");
    expect((await c.admin("/v1/apps/com.acme.short", { method: "DELETE" })).status).toBe(204);
    expect((await c.admin("/v1/apps/com.acme.back", { method: "DELETE" })).status).toBe(204);
    await c.deploy("com.acme.back", FULL);
    const status = await eventually(
      async () => (await (await c.admin("/v1/apps/com.acme.short/data")).json()) as { purgedAt?: number },
      (s) => s.purgedAt !== undefined,
    );
    expect(status.purgedAt).toBeDefined();
    expect(await c.read("com.acme.back")).toEqual({ notes: ["u1"], kv: ["k-u1"], files: ["f-u1"], shared: null });
    expect(((await (await c.admin("/v1/apps/com.acme.back/data")).json()) as Record<string, unknown>).purgeAt).toBeUndefined();
    await c.deploy("com.acme.short", FULL);
    expect(await c.read("com.acme.short")).toEqual({ notes: [], kv: [], files: [], shared: null });
  });
});
