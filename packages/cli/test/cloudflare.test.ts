import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deployCloudflare, parseService, serverPackageDir } from "../src/cloudflare.js";

/* deploy-cloudflare against a stand-in for wrangler that records each call and the configuration it got. */
const FAKE = `
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const c = args.indexOf("-c");
const config = c >= 0 ? readFileSync(args[c + 1], "utf8") : "";
const secrets = args.indexOf("--secrets-file");
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, config, secrets: secrets >= 0 ? JSON.parse(readFileSync(args[secrets + 1], "utf8")) : undefined }) + "\\n");
if (args[0] === "secret") process.stdout.write(process.env.FAKE_SECRETS ?? "[]");
if (args[0] === "deployments" || (args[0] === "r2" && args[2] === "info")) process.exit(1);
`;

let dir: string;
let log: string;
const serverDir = fileURLToPath(new URL("../../server", import.meta.url));
const calls = async () => (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; config: string; secrets?: Record<string, string> });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rootstock-cf-"));
  log = join(dir, "calls.log");
  await writeFile(join(dir, "wrangler.cjs"), FAKE);
  process.env.FAKE_LOG = log;
  delete process.env.FAKE_SECRETS;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const run = (extra: Partial<Parameters<typeof deployCloudflare>[0]> = {}) =>
  deployCloudflare({ url: "https://rs.example.workers.dev/", serverDir, secretsDir: join(dir, "secrets"), wrangler: [process.execPath, join(dir, "wrangler.cjs")], log: () => {}, ...extra });

describe.skipIf(!(await stat(join(serverDir, "dist/worker.js")).catch(() => false)))("rootstock deploy-cloudflare", () => {
  it("finds the installed server package", () => {
    expect(serverPackageDir(fileURLToPath(new URL("..", import.meta.url)))).toBe(serverDir.replace(/\/$/, ""));
  });

  it("validates first, and stops there on --dry-run", async () => {
    await run({ dryRun: true, bucket: "my-blobs", appOrigin: "https://{key}.rsapps.example", domains: ["rs.example.com"] });
    const c = await calls();
    expect(c.map((x) => x.args[0])).toEqual(["--version", "deploy"]);
    const deploy = c[1]!;
    expect(deploy.args).toEqual(expect.arrayContaining(["--dry-run", "--name", "rootstock", "--var", "ROOTSTOCK_URL:https://rs.example.workers.dev", "--domain", "rs.example.com", "ROOTSTOCK_APP_ORIGIN:https://{key}.rsapps.example"]));
    expect(deploy.args[deploy.args.indexOf("--message") + 1]).toMatch(/^rootstock-server \d/);
    // The package's configuration, with the worker by absolute path, the bucket and the route.
    expect(deploy.config).toContain(JSON.stringify(join(serverDir, "dist", "worker.js")));
    expect(deploy.config).toContain('"bucket_name": "my-blobs"');
    expect(deploy.config).toContain('"routes": [{"pattern":"*.rsapps.example/*","zone_name":"rsapps.example"}]');
    expect(deploy.config).not.toContain("$schema");
  });

  it("binds a service per --service, and tells the platform which origin goes to which", async () => {
    await run({ dryRun: true, services: [parseService("https://erp.example.com=erp-host"), parseService("https://hr.example.com/=hr-host")] });
    const deploy = (await calls())[1]!;
    expect(deploy.config).toContain('"services": [{"binding":"ROOTSTOCK_SERVICE_0","service":"erp-host"},{"binding":"ROOTSTOCK_SERVICE_1","service":"hr-host"}]');
    expect(deploy.args).toContain("ROOTSTOCK_SERVICE_ORIGINS:" + JSON.stringify({ "https://erp.example.com": "ROOTSTOCK_SERVICE_0", "https://hr.example.com": "ROOTSTOCK_SERVICE_1" }));
    for (const bad of ["erp-host", "http://erp.example.com=erp-host", "https://erp.example.com/api=erp-host", "https://erp.example.com=Erp_Host"]) expect(() => parseService(bad)).toThrow(/--service/);
    await expect(run({ dryRun: true, services: [parseService("https://a.example=x"), parseService("https://a.example=y")] })).rejects.toThrow(/twice/);
  });

  it("creates the bucket, generates missing secrets once and keeps them", async () => {
    await run({ name: "rs-staging" });
    const c = await calls();
    expect(c.map((x) => x.args.slice(0, 3).join(" "))).toEqual(["--version", "deploy --name rs-staging", "deployments status --name", "r2 bucket info", "r2 bucket create", "secret list --name", "deploy --name rs-staging"]);
    const kept = JSON.parse(await readFile(join(dir, "secrets", "cloudflare-rs-staging.secrets.json"), "utf8")) as Record<string, string>;
    expect(Object.keys(kept).sort()).toEqual(["ROOTSTOCK_KEK", "ROOTSTOCK_OPERATOR_KEY"]);
    expect(c.at(-1)!.secrets).toEqual(kept);
    expect((await stat(join(dir, "secrets", "cloudflare-rs-staging.secrets.json"))).mode & 0o777).toBe(0o600);
    // The worker has them now: nothing is generated, nothing uploaded.
    await rm(log);
    process.env.FAKE_SECRETS = JSON.stringify([{ name: "ROOTSTOCK_KEK" }, { name: "ROOTSTOCK_OPERATOR_KEY" }]);
    await run({ name: "rs-staging" });
    expect((await calls()).at(-1)!.args).not.toContain("--secrets-file");
  });

  it("refuses bad settings before calling wrangler", async () => {
    await expect(run({ url: "http://rs.example.com" })).rejects.toThrow(/https/);
    await expect(run({ bucket: "Bad_Bucket" })).rejects.toThrow(/bucket/);
    await expect(run({ appOrigin: "https://apps.example/{key}" })).rejects.toThrow(/app-origin/);
    await expect(run({ url: "https://rs.rsapps.example", appOrigin: "https://{key}.rsapps.example" })).rejects.toThrow(/under the app origins/);
    await expect(run({ wrangler: [join(dir, "no-such-wrangler")] })).rejects.toThrow(/wrangler/);
  });
});
