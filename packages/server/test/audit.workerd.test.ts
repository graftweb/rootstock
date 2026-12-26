/// <reference types="node" />
/*
 * The audit log on workerd: admin changes through every module, with each kind of credential,
 * recorded after they succeed; GET /v1/audit and the host client.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packageDigest, type AuditEntry } from "@graftweb/rootstock-protocol";
import { createAdminClient, createOperatorClient, generateSigningKey } from "../../host/src/index.js";
import { workerdConfig, workerdDirectories } from "../src/workerd.js";
import { storedZip } from "./helpers/zip.js";

const ADMIN = "test-admin-key";
const OPERATOR = "test-operator-key";
const APP = "com.acme.audited";
let dir: string;
let child: ChildProcess;
let base: string;

const admin = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: "Bearer " + ADMIN, "content-type": "application/json", ...(init.headers as Record<string, string>) } });
const audit = async (query = "") => {
  const res = await admin("/v1/audit" + query);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as { items: AuditEntry[]; cursor?: string };
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rootstock-audit-"));
  const script = join(dir, "worker.js");
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/bundle.mjs", import.meta.url)), script], { stdio: "inherit" });
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = "http://127.0.0.1:" + port;
  const config = workerdConfig({ port, dataDir: dir, url: base, kek: btoa("k".repeat(32)), adminKeys: "acme:" + ADMIN, operatorKey: OPERATOR, workerScript: script, configDir: dir });
  for (const d of workerdDirectories({ dataDir: dir })) await mkdir(d, { recursive: true });
  await writeFile(join(dir, "workerd.capnp"), config);
  const workerd = "workerd";
  const bin = ((await import(workerd)) as { default: string }).default;
  child = spawn(bin, ["serve", join(dir, "workerd.capnp"), "--experimental"], { stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 100; i++) {
    if (await fetch(base + "/").then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("workerd did not start");
}, 30_000);

afterAll(async () => {
  child?.kill();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("the audit log on workerd", () => {
  let kid: string;

  it("records what the operator, a static key and the tenant's key change", async () => {
    const { key, publicJwk } = await generateSigningKey("EdDSA");
    kid = publicJwk.kid!;
    await createOperatorClient({ url: base, operatorKey: OPERATOR }).putTenant("acme", { issuer: "https://erp.acme.test", jwks: { keys: [publicJwk] } });

    const files = { "rootstock.json": JSON.stringify({ rootstock: 1, id: APP, version: "1.0.0", compatibilityDate: "2026-12-01" }), "worker/index.js": "export default { fetch: () => new Response('ok') };" };
    const enc = new TextEncoder();
    const digest = await packageDigest(Object.entries(files).map(([p, c]) => [p, enc.encode(c)] as const));
    expect((await admin("/v1/apps/" + APP + "/packages/" + digest, { method: "PUT", body: storedZip(files) })).ok).toBe(true);
    const dep = (await (await admin("/v1/apps/" + APP + "/deployments", { method: "POST", body: JSON.stringify({ digest }) })).json()) as { id: string };
    expect((await admin("/v1/apps/" + APP + "/secrets/API_KEY", { method: "PUT", body: JSON.stringify({ value: "s3cret-value" }) })).ok).toBe(true);
    // Fails: not recorded.
    expect((await admin("/v1/apps/" + APP + "/rollback", { method: "POST", body: JSON.stringify({ to: "dnope" }) })).status).toBe(404);
    expect((await admin("/v1/apps/" + APP + "/export")).ok).toBe(true);

    // private_key_jwt through auth's own routes: the JWT (and its jti) is checked once.
    const jwt = createAdminClient({ url: base, tenantId: "acme", key });
    await jwt.putPolicy({ allowDirectClients: true });
    const grant = await jwt.putGrant(APP, { appPermissions: [], delegable: [], offline: false });
    await jwt.revokeUser("u1");

    const { items } = await audit();
    expect(items.map((e) => e.action)).toEqual(["tenant.put", "package.upload", "deployment.create", "secret.put", "data.export", "policy.put", "grant.put", "user.revoke"]);
    const by = (action: string) => items.find((e) => e.action === action)!;
    expect(by("tenant.put")).toMatchObject({ actor: { kind: "operator" }, detail: { issuer: "https://erp.acme.test" } });
    expect(by("package.upload")).toMatchObject({ actor: { kind: "admin-key" }, appId: APP, target: digest });
    expect(by("deployment.create")).toMatchObject({ appId: APP, detail: { deployment: dep.id, version: "1.0.0", digest } });
    expect(by("secret.put")).toMatchObject({ appId: APP, target: "API_KEY", detail: { fingerprint: expect.any(String) } });
    expect(by("grant.put")).toMatchObject({ actor: { kind: "tenant-key", kid }, appId: APP, detail: { revision: grant.revision } });
    expect(by("user.revoke")).toMatchObject({ target: "u1", detail: { before: expect.any(Number) } });
    for (const e of items) expect(e.requestId).toMatch(/.+/);
    expect(JSON.stringify(items)).not.toContain("s3cret-value");
  });

  it("does not record reads", async () => {
    const before = (await audit()).items.length;
    await admin("/v1/apps/" + APP + "/deployments");
    await admin("/v1/apps/" + APP + "/secrets");
    await admin("/v1/policy");
    expect((await audit()).items.length).toBe(before);
  });

  it("pages and filters, through the host client too", async () => {
    const all = (await audit("?limit=1000")).items;
    expect((await audit("?limit=2")).items.map((e) => e.id)).toEqual(all.slice(-2).map((e) => e.id));
    expect((await audit("?after=" + all[0]!.id + "&limit=2")).items.map((e) => e.id)).toEqual(all.slice(1, 3).map((e) => e.id));
    expect((await audit("?before=" + all[3]!.id + "&limit=2")).items.map((e) => e.id)).toEqual(all.slice(1, 3).map((e) => e.id));
    expect((await audit("?appId=" + APP)).items.every((e) => e.appId === APP)).toBe(true);
    expect((await audit("?action=secret.put")).items.map((e) => e.action)).toEqual(["secret.put"]);
    const client = createAdminClient({ url: base, tenantId: "acme", apiKey: ADMIN });
    const page = await client.audit({ action: "deployment.create" });
    expect(page.items).toHaveLength(1);
    expect(page.cursor).toBe(page.items[0]!.id);
    expect((await admin("/v1/audit?limit=0")).status).toBe(400);
    expect((await admin("/v1/audit", { method: "POST" })).status).toBe(405);
    expect((await fetch(base + "/v1/audit")).status).toBe(401);
  });

  it("keeps each tenant's log apart", async () => {
    const { publicJwk } = await generateSigningKey("EdDSA");
    await createOperatorClient({ url: base, operatorKey: OPERATOR }).putTenant("other", { issuer: "https://other.test", jwks: { keys: [publicJwk] } });
    expect((await audit("?action=tenant.put")).items).toHaveLength(1);
  });
});
