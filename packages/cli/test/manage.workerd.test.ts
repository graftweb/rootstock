import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOperatorClient, generateSigningKey } from "@graftweb/rootstock-host";
import type { Deployment, DeploymentHistory } from "@graftweb/rootstock-protocol";
import { deploy } from "../src/deploy.js";
import { previousDeployment, runManage, type ManageCommand } from "../src/manage.js";
import { startWorkerd, type Running } from "../src/serve.js";

const dep = (id: string, digest: string, status: Deployment["status"]): Deployment => ({ id, appId: "a", digest, version: "1.0.0", schemaVersion: 1, status, createdAt: 0 });

describe("previousDeployment", () => {
  it("is the newest superseded deployment older than the active one, with other code", () => {
    const h: DeploymentHistory = { active: "d4", deployments: [dep("d5", "z", "failed"), dep("d4", "a", "active"), dep("d3", "a", "superseded"), dep("d2", "b", "superseded"), dep("d1", "a", "superseded")] };
    expect(previousDeployment(h)?.id).toBe("d2");
    expect(previousDeployment({ active: null, deployments: [] })).toBeUndefined();
    expect(previousDeployment({ active: "d1", deployments: [dep("d1", "a", "active")] })).toBeUndefined();
  });
});

/* The admin commands against a real workerd. Needs the server built (npm run build), as rootstock serve does. */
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

let run: Running | undefined;
let dir: string | undefined;
let url = "";
afterAll(async () => {
  run?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

const APP = "com.test.manage";

async function source(version: string, migration = "CREATE TABLE t (x);\n"): Promise<string> {
  const src = join(dir!, "app-" + version + "-" + Math.random().toString(36).slice(2));
  await mkdir(join(src, "server"), { recursive: true });
  await mkdir(join(src, "migrations"), { recursive: true });
  const manifest = { rootstock: 1, id: APP, version, compatibilityDate: "2026-12-01", resources: { DB: { type: "sql" } }, egress: ["https://api.example.com"], auth: { scopes: { "notes.read": { description: "read notes" } } } };
  await writeFile(join(src, "rootstock.json"), JSON.stringify(manifest));
  await writeFile(join(src, "server/index.js"), "export default { fetch: () => new Response(" + JSON.stringify(version) + ") };\n");
  await writeFile(join(src, "migrations/0001_init.sql"), migration);
  return src;
}

/** Run a command with --json and return what it printed. */
async function cli(cmd: ManageCommand, ...args: string[]): Promise<unknown> {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await runManage(cmd, [...args, "--json", "--url", url, "--key", "key1", "--tenant", "t1"])).toBe(0);
    return JSON.parse(String(log.mock.calls.at(-1)![0]));
  } finally {
    log.mockRestore();
  }
}

describe.skipIf(!built)("admin commands with workerd", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "rootstock-manage-"));
    const port = await freePort();
    url = "http://127.0.0.1:" + port;
    run = await startWorkerd({ port, host: "127.0.0.1", dataDir: join(dir, "data"), url, adminKeys: "t1:key1", quiet: true });
    const { publicJwk } = await generateSigningKey("EdDSA");
    await createOperatorClient({ url, operatorKey: run.operatorKey }).putTenant("t1", { issuer: "https://host.test", jwks: { keys: [publicJwk] } });
  }, 30_000);

  it("lists deployments and rolls back to the previous one", async () => {
    const t = { url, key: "key1", tenant: "t1" };
    const v1 = await deploy({ ...t, source: await source("1.0.0") });
    const v2 = await deploy({ ...t, source: await source("2.0.0") });
    let h = (await cli("deployments", "--app", APP)) as DeploymentHistory;
    expect(h.active).toBe(v2.deployment.id);
    expect(h.deployments.map((d) => d.version)).toEqual(["2.0.0", "1.0.0"]);
    const back = (await cli("rollback", "--app", APP)) as Deployment;
    expect(back).toMatchObject({ version: "1.0.0", digest: v1.digest, status: "active" });
    h = (await cli("deployments", "--app", APP, "--limit", "1")) as DeploymentHistory;
    expect(h).toEqual({ active: back.id, deployments: [expect.objectContaining({ id: back.id })] });
    const forward = (await cli("rollback", "--app", APP, "--to", v2.deployment.id)) as Deployment;
    expect(forward.version).toBe("2.0.0");
  }, 60_000);

  it("promotes a draft", async () => {
    await deploy({ url, key: "key1", tenant: "t1", source: await source("3.0.0"), app: APP + "--draft-1" });
    const d = (await cli("promote", APP + "--draft-1")) as Deployment;
    expect(d).toMatchObject({ appId: APP, version: "3.0.0", status: "active" });
  }, 60_000);

  it("describes the app, sets and lists secrets, and shows the grant", async () => {
    expect(await cli("describe", "--app", APP)).toMatchObject({ appId: APP, version: "3.0.0", scopes: { "notes.read": { description: "read notes" } } });
    expect(await cli("secrets", "set", "API_KEY", "s3cret", "--app", APP)).toMatchObject({ name: "API_KEY", set: true });
    const list = (await cli("secrets", "list", "--app", APP)) as { name: string; set: boolean }[];
    expect(list).toEqual([expect.objectContaining({ name: "API_KEY", set: true })]);
    expect(JSON.stringify(list)).not.toContain("s3cret");
    const g = (await cli("grant", "show", "--app", APP)) as { grant: unknown; missing: { egress: string[] } };
    expect(g.grant).toBeNull();
    expect(g.missing.egress).toEqual(["https://api.example.com"]);
  }, 60_000);

  it("reports an edited migration with the gateway's code", async () => {
    await expect(deploy({ url, key: "key1", tenant: "t1", source: await source("4.0.0", "CREATE TABLE t (x, y);\n") })).rejects.toMatchObject({ code: "E_MIGRATION_CHANGED" });
  }, 60_000);
});
