/*
 * A small benchmark of a local workerd: cold load of an app, hot request latency, SQL, KV, 1 MiB
 * blobs and one app-to-app hop. Measured from the client over HTTP on the same machine, so each
 * number includes the gateway, token check and loopback HTTP. Requests are sequential and paced
 * under the gateway's per-caller rate limit.
 *
 *   npm run build && npm run bench -w packages/conformance [-- --json out.json]
 */
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, platform, release, totalmem, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../../cli/src/build.js";
import { startTarget } from "../suite/target.js";
import { createTenant } from "../suite/tenant.js";

const N = Number(process.env.BENCH_N ?? 200);
const COLD = Number(process.env.BENCH_COLD ?? 5);

interface Stats {
  name: string;
  n: number;
  meanMs: number;
  p50Ms: number;
  p90Ms: number;
  p99Ms: number;
}

function stats(name: string, samples: number[]): Stats {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  const round = (x: number) => Math.round(x * 100) / 100;
  return { name, n: s.length, meanMs: round(s.reduce((a, b) => a + b, 0) / s.length), p50Ms: round(at(0.5)), p90Ms: round(at(0.9)), p99Ms: round(at(0.99)) };
}

async function time(fn: () => Promise<Response>): Promise<number> {
  const started = performance.now();
  const r = await fn();
  await r.arrayBuffer();
  const ms = performance.now() - started;
  if (!r.ok) throw new Error(`status ${r.status}`);
  return ms;
}

/** The gateway rate-limits each caller of an app (50/s with bursts); requests are paced below that. */
const PACE_MS = 1000 / 40;

async function series(name: string, fn: () => Promise<Response>, n = N): Promise<Stats> {
  const samples: number[] = [];
  for (let i = 0; i < Math.min(20, n) + n; i++) {
    const started = performance.now();
    const ms = await time(fn);
    if (i >= Math.min(20, n)) samples.push(ms);
    const rest = PACE_MS - (performance.now() - started);
    if (rest > 0) await new Promise((r) => setTimeout(r, rest));
  }
  return stats(name, samples);
}

const target = await startTarget();
const t = await createTenant(target);
const results: Stats[] = [];
try {
  await t.deploy("peer");
  await t.grantAll("conformance.peer");
  await t.deploy("bench");
  await t.grantAll("bench.main");
  const call = (path: string, init?: RequestInit) => t.call("bench.main", path, init);
  await (await call("/sql/seed")).arrayBuffer();
  // Tokens are cached by the token client, so the series measure the platform, not the exchange.
  await (await call("/ping")).arrayBuffer();

  // Cold load: a new deployment has a new loader name; its first request loads the worker.
  const source = fileURLToPath(new URL("../fixtures/bench", import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "rootstock-bench-"));
  const cold: number[] = [];
  try {
    await cp(source, dir, { recursive: true });
    const manifestFile = join(dir, "rootstock.json");
    const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as { version: string };
    for (let i = 0; i < COLD; i++) {
      manifest.version = `1.0.${i + 1}`;
      await writeFile(manifestFile, JSON.stringify(manifest));
      const built = await build({ dir, write: false, sourcemap: false });
      await t.admin.putPackage("bench.main", built.digest, built.zip as Uint8Array<ArrayBuffer>);
      let d = await t.admin.deploy("bench.main", { digest: built.digest });
      while (d.status !== "active" && d.status !== "failed") {
        await new Promise((r) => setTimeout(r, 100));
        d = (await t.admin.listDeployments("bench.main")).deployments.find((x) => x.id === d.id) ?? d;
      }
      // Wait out the active-pointer cache so the request goes to the new deployment.
      await new Promise((r) => setTimeout(r, 1200));
      cold.push(await time(() => call("/ping")));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  results.push(stats("cold load (first request of a new deployment)", cold));

  const mib = new Uint8Array(1024 * 1024).map((_, i) => i & 0xff);
  results.push(await series("hot request (GET /ping)", () => call("/ping")));
  results.push(await series("SQL read (one row by key)", () => call("/sql/read")));
  results.push(await series("SQL write (UPDATE one row)", () => call("/sql/write")));
  results.push(await series("KV put", () => call("/kv/put")));
  results.push(await series("KV get", () => call("/kv/get")));
  results.push(await series("blob put 1 MiB", () => call("/blob/put", { method: "PUT", body: mib }), Math.min(N, 50)));
  results.push(await series("blob get 1 MiB", () => call("/blob/get"), Math.min(N, 50)));
  results.push(await series("app → app, one hop", () => call("/peer")));
} finally {
  await t.dispose();
  await target.stop();
}

const workerd = JSON.parse(await readFile(fileURLToPath(new URL("../../../node_modules/workerd/package.json", import.meta.url)), "utf8")) as { version: string };
const machine = {
  cpu: cpus()[0]?.model ?? "unknown",
  cores: cpus().length,
  memoryGiB: Math.round(totalmem() / 2 ** 30),
  os: `${platform()} ${release()}`,
  node: process.version,
  workerd: workerd.version,
};
const lines = [
  `Machine: ${machine.cpu}, ${machine.cores} cores, ${machine.memoryGiB} GiB, ${machine.os}; Node ${machine.node}; workerd ${machine.workerd}.`,
  "",
  "| Operation | n | mean ms | p50 ms | p90 ms | p99 ms |",
  "|---|---|---|---|---|---|",
  ...results.map((r) => `| ${r.name} | ${r.n} | ${r.meanMs} | ${r.p50Ms} | ${r.p90Ms} | ${r.p99Ms} |`),
];
console.log(lines.join("\n"));
const out = process.argv.indexOf("--json");
if (out >= 0 && process.argv[out + 1]) await writeFile(process.argv[out + 1]!, JSON.stringify({ machine, results }, null, 2) + "\n");
