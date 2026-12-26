import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminClient, createOperatorClient, generateSigningKey } from "@graftweb/rootstock-host";
import { packageDigest } from "@graftweb/rootstock-protocol";
import { deploy } from "../src/deploy.js";
import { readZip } from "../src/zip.js";
import { startWorkerd, type Running } from "../src/serve.js";

/* GET /packages/{digest|active} and check --against active, against a real workerd. Needs npm run build. */
const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const built = existsSync(fileURLToPath(new URL("../../server/dist/worker.js", import.meta.url))) && existsSync(bin);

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
let dir = "";
let url = "";
const APP = "com.test.check";
afterAll(async () => {
  run?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function source(name: string, migrations: Record<string, string>): Promise<string> {
  const src = join(dir, name);
  await mkdir(join(src, "server"), { recursive: true });
  await mkdir(join(src, "migrations"), { recursive: true });
  await writeFile(join(src, "rootstock.json"), JSON.stringify({ rootstock: 1, id: APP, version: "1.0.0", compatibilityDate: "2026-12-01", resources: { DB: { type: "sql" } } }));
  await writeFile(join(src, "server/index.js"), "export default { fetch: () => new Response('ok') };\n");
  for (const [file, sql] of Object.entries(migrations)) await writeFile(join(src, "migrations", file), sql);
  return src;
}

const cli = (...args: string[]) =>
  promisify(execFile)(process.execPath, [bin, ...args, "--json", "--url", url, "--key", "key1", "--tenant", "t1"]).then(
    (r) => ({ code: 0, out: JSON.parse(r.stdout) as { ok: boolean; issues: { severity: string; where: string; message: string }[] } }),
    (e: { code: number; stdout: string }) => ({ code: e.code, out: JSON.parse(e.stdout) as { ok: boolean; issues: { severity: string; where: string; message: string }[] } }),
  );

describe.skipIf(!built)("packages and check --against active with workerd", () => {
  let digest: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "rootstock-check-"));
    const port = await freePort();
    url = "http://127.0.0.1:" + port;
    run = await startWorkerd({ port, host: "127.0.0.1", dataDir: join(dir, "data"), url, adminKeys: "t1:key1", quiet: true });
    const { publicJwk } = await generateSigningKey("EdDSA");
    await createOperatorClient({ url, operatorKey: run.operatorKey }).putTenant("t1", { issuer: "https://host.test", jwks: { keys: [publicJwk] } });
    digest = (await deploy({ url, key: "key1", tenant: "t1", source: await source("v1", { "0001_init.sql": "CREATE TABLE t (x);\n" }) })).digest;
  }, 30_000);

  it("downloads a package by digest or as the active one", async () => {
    const client = createAdminClient({ url, tenantId: "t1", apiKey: "key1" });
    const active = await client.getPackage(APP, "active");
    expect(active.digest).toBe(digest);
    const files = readZip(active.zip);
    expect([...files.keys()].sort()).toEqual(["migrations/0001_init.sql", "rootstock.json", "worker/index.js"]);
    expect(await packageDigest(files)).toBe(digest);
    expect((await client.getPackage(APP, digest)).digest).toBe(digest);
    await expect(client.getPackage("com.test.other", digest)).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    await expect(client.getPackage("com.test.other", "active")).rejects.toMatchObject({ code: "E_NO_DEPLOYMENT" });
    await expect(client.getPackage(APP, "nope")).rejects.toMatchObject({ code: "E_INVALID_REQUEST" });
  });

  it("compares the source with the active deployment", async () => {
    const fine = await cli("check", await source("v2", { "0001_init.sql": "CREATE TABLE t (x);\n", "0002_more.sql": "CREATE TABLE u (y);\n" }), "--against", "active");
    expect(fine).toMatchObject({ code: 0, out: { ok: true, issues: [] } });
    const edited = await cli("check", await source("v3", { "0001_init.sql": "CREATE TABLE t (x, z);\n" }), "--against", "active");
    expect(edited.code).toBe(1);
    expect(edited.out.issues).toEqual([expect.objectContaining({ severity: "error", where: "migrations/0001_init.sql", message: expect.stringContaining("has changed") })]);
  }, 30_000);
});
