/// <reference types="node" />
/*
 * The deployment safety net on workerd: the smoke check before a deployment takes traffic, and
 * canaries that serve a share of the requests until their numbers, their deadline or an admin
 * decide them.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packageDigest, type AuditEntry, type Deployment, type DeploymentHistory, type LogPage } from "@graftweb/rootstock-protocol";
import { workerdConfig, workerdDirectories } from "../src/workerd.js";
import { hostCredentials } from "./helpers/host-jwt.js";
import { freePorts, untilReady } from "./helpers/port.js";
import { storedZip } from "./helpers/zip.js";

const ADMIN = "test-admin-key";
const OPERATOR = "test-operator-key";
const APP = "com.acme.safe";
let dir: string;
let child: ChildProcess;
let base: string;
let hostAuth: () => Promise<Record<string, string>>;

const admin = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: "Bearer " + ADMIN, "content-type": "application/json", ...(init.headers as Record<string, string>) } });
/** A request to the app as the host (a fresh admin JWT: static keys only open /v1). */
const call = async (path = "/") => fetch(base + "/acme/" + APP + path, { headers: await hostAuth() });
const history = async () => (await (await admin("/v1/apps/" + APP + "/deployments")).json()) as DeploymentHistory;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Upload a package of APP whose worker is source; resolves to its digest. */
async function upload(version: string, source: string, extra: Record<string, string> = {}, manifest: Record<string, unknown> = {}): Promise<string> {
  const files: Record<string, string> = {
    "rootstock.json": JSON.stringify({ rootstock: 1, id: APP, version, compatibilityDate: "2026-12-01", ...manifest }),
    "worker/index.js": source,
    ...extra,
  };
  const enc = new TextEncoder();
  const digest = await packageDigest(Object.entries(files).map(([p, c]) => [p, enc.encode(c)] as const));
  const res = await admin("/v1/apps/" + APP + "/packages/" + digest, { method: "PUT", body: storedZip(files) });
  expect(res.ok, await res.clone().text()).toBe(true);
  return digest;
}

const deploy = (digest: string, extra: Record<string, unknown> = {}) => admin("/v1/apps/" + APP + "/deployments", { method: "POST", body: JSON.stringify({ digest, ...extra }) });

/** A worker that answers its version (with status when given; its health check passes regardless). */
const answering = (version: string, status = 200) => `export default { fetch: () => new Response(${JSON.stringify(version)}, { status: ${status} }), health() {} };`;

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; ; ) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error("timed out waiting for " + what + ": " + JSON.stringify(v));
    await sleep(100);
  }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rootstock-deploy-"));
  const script = join(dir, "worker.js");
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/bundle.mjs", import.meta.url)), script], { stdio: "inherit" });
  const port = await freePorts();
  base = "http://127.0.0.1:" + port;
  const config = workerdConfig({ port, dataDir: dir, url: base, kek: btoa("k".repeat(32)), adminKeys: "acme:" + ADMIN, operatorKey: OPERATOR, workerScript: script, configDir: dir });
  for (const d of workerdDirectories({ dataDir: dir })) await mkdir(d, { recursive: true });
  await writeFile(join(dir, "workerd.capnp"), config);
  await start();
  hostAuth = await hostCredentials(base, OPERATOR, "acme");
}, 30_000);

async function start(): Promise<void> {
  const workerd = "workerd";
  const bin = ((await import(workerd)) as { default: string }).default;
  child = spawn(bin, ["serve", join(dir, "workerd.capnp"), "--experimental"], { stdio: ["ignore", "ignore", "inherit"] });
  await untilReady(child, base + "/");
}

/** Stop the server, change the stored rows of deployment id with edit, and start it again. */
async function editStoredDeployment(id: string, edit: (row: { canary: string | null; error: string | null }) => { canary: string | null; error: string | null }): Promise<void> {
  const stopped = new Promise((r) => child.once("exit", r));
  child.kill();
  await stopped;
  // Through the builtin: Vite does not resolve node:sqlite.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  let found = 0;
  for (const f of (await readdir(join(dir, "do"), { recursive: true })).filter((f) => f.endsWith(".sqlite") && !f.endsWith("metadata.sqlite"))) {
    const db = new DatabaseSync(join(dir, "do", f));
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deployments'").get()) continue;
      const row = db.prepare("SELECT canary, error FROM deployments WHERE id = ?").get(id) as { canary: string | null; error: string | null } | undefined;
      if (!row) continue;
      const next = edit(row);
      db.prepare("UPDATE deployments SET canary = ?, error = ? WHERE id = ?").run(next.canary, next.error, id);
      found++;
    } finally {
      db.close();
    }
  }
  expect(found).toBe(1);
  await start();
}

afterAll(async () => {
  child?.kill();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("the smoke check on workerd", () => {
  it("passes a worker without a health handler, and one whose health() passes", async () => {
    const first = await deploy(await upload("1.0.0", answering("v1")));
    expect(first.status, await first.clone().text()).toBe(201);
    expect(((await first.json()) as Deployment).check).toMatchObject({ result: "passed", status: 204 });
    const plain = await deploy(await upload("1.0.1", `export default { fetch: (r) => new Response("v1", { status: new URL(r.url).pathname === "/" ? 200 : 404 }) };`));
    expect(((await plain.json()) as Deployment).check).toMatchObject({ result: "none", status: 404 });
    const healthy = `export default { fetch: () => new Response("v2"), health(event, env) { if (event.deployment !== env.RS.deployment.id) throw new Error("wrong deployment"); } };`;
    const second = (await (await deploy(await upload("2.0.0", healthy))).json()) as Deployment;
    expect(second).toMatchObject({ status: "active", check: { result: "passed", status: 204 } });
    expect(await (await call()).text()).toBe("v2");
  });

  it("fails a deployment whose health() fails, whose module throws, or that hangs, and keeps the active one", async () => {
    const active = (await history()).active;
    const cases: [string, string, number][] = [
      ["3.0.0", `export default { fetch: () => new Response("v3"), health() { return new Response("db unreachable", { status: 503 }); } };`, 503],
      ["3.0.1", `throw new Error("broken at load"); export default {};`, 0],
      ["3.0.2", `export default { fetch: () => new Response("v3"), health() { return new Promise((r) => setTimeout(r, 30_000)); } };`, 0],
    ];
    for (const [version, source, status] of cases) {
      const res = await deploy(await upload(version, source));
      expect(res.status, version).toBe(422);
      const body = (await res.json()) as { error: { code: string; detail: Record<string, unknown> } };
      expect(body.error.code).toBe("E_DEPLOY_CHECK_FAILED");
      expect(body.error.detail).toMatchObject({ status });
    }
    const h = await history();
    expect(h.active).toBe(active);
    expect(h.items.slice(0, 3).map((d) => [d.version, d.status, d.error?.code, d.check?.result])).toEqual([
      ["3.0.2", "failed", "E_DEPLOY_CHECK_FAILED", "failed"],
      ["3.0.1", "failed", "E_DEPLOY_CHECK_FAILED", "failed"],
      ["3.0.0", "failed", "E_DEPLOY_CHECK_FAILED", "failed"],
    ]);
    expect(h.items[2]!.check!.error).toContain("db unreachable");
    expect(h.items[1]!.check!.error).toContain("broken at load");
    expect(await (await call()).text()).toBe("v2");
    const health = (p: LogPage) => p.items.filter((e) => e.type === "event" && e.event === "health");
    const log = await until(async () => (await (await admin("/v1/apps/" + APP + "/logs?type=event")).json()) as LogPage, (p) => health(p).length >= 6, "the health events in the log");
    expect(health(log).map((e) => (e as { error?: string }).error ?? "").filter((e) => e).sort()).toEqual([
      expect.stringContaining("broken at load"),
      expect.stringContaining("db unreachable"),
      expect.stringContaining("did not answer within 10000 ms"),
    ]);
  }, 30_000);

  it("counts the schema of a deployment that failed its check: rollback guards it", async () => {
    const sql = { resources: { DB: { type: "sql" } } };
    const ok = await deploy(await upload("4.0.0", answering("v4"), { "migrations/0001_a.sql": "CREATE TABLE a (x);" }, sql));
    expect(ok.status, await ok.clone().text()).toBe(201);
    const v4 = (await ok.json()) as Deployment;
    const bad = await deploy(
      await upload("4.1.0", `export default { fetch: () => new Response("v41"), health() { throw new Error("no"); } };`, { "migrations/0001_a.sql": "CREATE TABLE a (x);", "migrations/0002_b.sql": "CREATE TABLE b (y);" }, sql),
    );
    expect(bad.status).toBe(422);
    const rollback = await admin("/v1/apps/" + APP + "/rollback", { method: "POST", body: JSON.stringify({ to: v4.id }) });
    expect(rollback.status).toBe(409);
    expect(((await rollback.json()) as { error: { code: string } }).error.code).toBe("E_SCHEMA_MISMATCH");
  });
});

describe("canaries on workerd", () => {
  it("splits requests, then promotes a canary whose numbers are good", async () => {
    expect((await deploy(await upload("5.0.0", answering("v5")))).status).toBe(201);
    const res = await deploy(await upload("6.0.0", answering("v6")), { canary: { percent: 50, requests: 10, maxErrorRate: 0 } });
    expect(res.status, await res.clone().text()).toBe(201);
    const canary = (await res.json()) as Deployment;
    expect(canary).toMatchObject({ status: "canary", check: { result: "passed", status: 204 }, canary: { percent: 50, requests: 10, maxErrorRate: 0, served: 0, failed: 0 } });
    // While it runs, nothing else deploys.
    const busy = await deploy(await upload("6.0.1", answering("v61")));
    expect(busy.status).toBe(409);
    const seen = new Set<string>();
    const h = await until(
      async () => {
        seen.add(await (await call()).text());
        return history();
      },
      (h) => h.active === canary.id,
      "the canary's promotion",
    );
    expect([...seen].sort()).toEqual(["v5", "v6"]);
    expect(h.items.find((d) => d.id === canary.id)!.canary).toMatchObject({ served: 10, failed: 0, outcome: "promoted" });
    await sleep(1100); // the pointer's TTL
    expect(await (await call()).text()).toBe("v6");
    const audit = (await (await admin("/v1/audit?action=canary.end")).json()) as { items: AuditEntry[] };
    expect(audit.items.at(-1)).toMatchObject({ actor: { kind: "platform" }, appId: APP, detail: { deployment: canary.id, outcome: "promoted" } });
  }, 30_000);

  it("rolls back a canary that fails too often", async () => {
    const active = (await history()).active;
    const res = await deploy(await upload("7.0.0", answering("v7", 500)), { canary: { percent: 99, requests: 20, maxErrorRate: 0.1 } });
    expect(res.status, await res.clone().text()).toBe(201);
    const canary = (await res.json()) as Deployment;
    const h = await until(
      async () => {
        await call();
        return history();
      },
      (h) => h.items.find((d) => d.id === canary.id)!.status === "failed",
      "the canary's failure",
    );
    const d = h.items.find((x) => x.id === canary.id)!;
    expect(d.error?.code).toBe("E_CANARY_FAILED");
    // More than 10% of 20 cannot be avoided after the third failure.
    expect(d.canary).toMatchObject({ failed: 3, outcome: "failed" });
    expect(h.active).toBe(active);
    await sleep(1100);
    expect(await (await call()).text()).toBe("v6");
    const audit = (await (await admin("/v1/audit?action=canary.end")).json()) as { items: AuditEntry[] };
    expect(audit.items.at(-1)).toMatchObject({ actor: { kind: "platform" }, detail: { deployment: canary.id, outcome: "failed" } });
  }, 30_000);

  it("counts limit errors and wall-clock timeouts of the canary as failures, not as strikes against the active deployment", async () => {
    const active = (await history()).active;
    const failedBy = async (source: string) => {
      const res = await deploy(await upload("7.1." + Math.floor(Math.random() * 1e6), source), { canary: { percent: 99, requests: 5, maxErrorRate: 0 } });
      expect(res.status, await res.clone().text()).toBe(201);
      const canary = (await res.json()) as Deployment;
      const h = await until(
        async () => {
          await call();
          return history();
        },
        (h) => h.items.find((d) => d.id === canary.id)!.status === "failed",
        "the canary's failure",
        70_000,
      );
      return h.items.find((d) => d.id === canary.id)!;
    };
    // The platform's limit error, as the app's code would see it.
    const limited = await failedBy(`export default { fetch() { throw new Error("Too many subrequests."); }, health() {} };`);
    expect(limited).toMatchObject({ error: { code: "E_CANARY_FAILED" }, canary: { failed: 1, outcome: "failed" } });
    // No answer within the 30 s wall clock.
    const stalled = await failedBy(`export default { fetch: () => new Promise((r) => setTimeout(() => r(new Response("late")), 40_000)), health() {} };`);
    expect(stalled).toMatchObject({ error: { code: "E_CANARY_FAILED" }, canary: { failed: 1, outcome: "failed" } });
    expect((await history()).active).toBe(active);
    // The breaker counts strikes against the active deployment only: the canary's are its own numbers.
    const suspension = (await (await admin("/v1/apps/" + APP + "/suspension")).json()) as { suspended: unknown; strikes: unknown[] };
    expect(suspension).toMatchObject({ suspended: null, strikes: [] });
  }, 120_000);

  it("is promoted or aborted by an admin", async () => {
    expect((await admin("/v1/apps/" + APP + "/canary", { method: "POST", body: JSON.stringify({ action: "promote" }) })).status).toBe(409);
    const one = (await (await deploy(await upload("8.0.0", answering("v8")), { canary: { percent: 1 } })).json()) as Deployment;
    expect((await admin("/v1/apps/" + APP + "/canary", { method: "POST", body: JSON.stringify({ action: "nope" }) })).status).toBe(400);
    const aborted = await admin("/v1/apps/" + APP + "/canary", { method: "POST", body: JSON.stringify({ action: "abort" }) });
    expect(aborted.status).toBe(200);
    expect(await aborted.json()).toMatchObject({ id: one.id, status: "failed", error: { code: "E_CANARY_FAILED" }, canary: { outcome: "aborted" } });
    const two = (await (await deploy(await upload("8.0.1", answering("v81")), { canary: { percent: 1 } })).json()) as Deployment;
    const promoted = await admin("/v1/apps/" + APP + "/canary", { method: "POST", body: JSON.stringify({ action: "promote" }) });
    expect(await promoted.json()).toMatchObject({ id: two.id, status: "active", canary: { outcome: "promoted" } });
    expect((await history()).active).toBe(two.id);
    const audit = (await (await admin("/v1/audit?appId=" + APP)).json()) as { items: AuditEntry[] };
    expect(audit.items.filter((e) => e.action === "canary.end").slice(-2)).toMatchObject([
      { actor: { kind: "admin-key" }, detail: { deployment: one.id, outcome: "aborted" } },
      { actor: { kind: "admin-key" }, detail: { deployment: two.id, outcome: "promoted" } },
    ]);
  });

  it("reads a canary and an error code stored before 0.2.0 with their new names", async () => {
    const canary = (await (await deploy(await upload("9.0.0", answering("v9")), { canary: { percent: 1, durationMinutes: 60 } })).json()) as Deployment;
    const deadlineAt = canary.canary!.deadlineAt;
    await editStoredDeployment(canary.id, (row) => {
      const { durationMinutes, deadlineAt, ...rest } = JSON.parse(row.canary!) as Record<string, unknown>;
      return { canary: JSON.stringify({ ...rest, minutes: durationMinutes, deadline: deadlineAt }), error: row.error };
    });
    const read = (await history()).items.find((d) => d.id === canary.id)!;
    expect(read.canary).toMatchObject({ percent: 1, durationMinutes: 60, deadlineAt });
    expect(read.canary).not.toHaveProperty("minutes");
    expect(read.canary).not.toHaveProperty("deadline");
    const aborted = await admin("/v1/apps/" + APP + "/canary", { method: "POST", body: JSON.stringify({ action: "abort" }) });
    expect(await aborted.json()).toMatchObject({ id: canary.id, status: "failed", canary: { durationMinutes: 60, deadlineAt, outcome: "aborted" } });
    await editStoredDeployment(canary.id, (row) => ({ canary: row.canary, error: JSON.stringify({ ...(JSON.parse(row.error!) as object), code: "E_QUOTA" }) }));
    expect((await history()).items.find((d) => d.id === canary.id)!.error?.code).toBe("E_QUOTA_EXCEEDED");
  }, 30_000);

  it("is decided at its deadline", async () => {
    const res = await deploy(await upload("9.0.0", answering("v9")), { canary: { percent: 1, durationMinutes: 0.05 } });
    const canary = (await res.json()) as Deployment;
    expect(canary.status).toBe("canary");
    await until(history, (h) => h.active === canary.id, "the deadline's promotion");
  }, 15_000);

  it("refuses canary settings out of bounds, and a canary without an active deployment", async () => {
    const digest = await upload("10.0.0", answering("v10"));
    for (const canary of [{ percent: 0 }, { percent: 100 }, { percent: 5, requests: 0 }, { percent: 5, maxErrorRate: 2 }, { percent: 5, durationMinutes: 2000 }, { percent: 5, minutes: 1 }, "x"]) {
      expect((await deploy(digest, { canary })).status, JSON.stringify(canary)).toBe(400);
    }
    expect((await admin("/v1/apps/" + APP, { method: "DELETE" })).status).toBe(204);
    expect((await deploy(digest, { canary: { percent: 5 } })).status).toBe(409);
  });
});
