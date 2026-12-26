/*
 * Where the suite runs. With CONFORMANCE_URL and CONFORMANCE_OPERATOR_KEY set, against that
 * deployment (Cloudflare); otherwise against fresh workerd with a temporary data directory,
 * configured the way rootstock serve configures it: one process, or split into processes with
 * CONFORMANCE_TOPOLOGY=split.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer as createHttpServer, request, type Server } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Target {
  name: "workerd" | "remote";
  url: string;
  operatorKey: string;
  /** The app origin template the target serves (ROOTSTOCK_APP_ORIGIN), if any. */
  appOrigin?: string;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

const canListen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });

/**
 * The first of n free consecutive ports, below the systems' ephemeral ranges (Linux from 32768, macOS from 49152):
 * where one hands out ports in order (macOS), another test asking for a free port would likely get the one after ours.
 */
async function consecutivePorts(n: number): Promise<number> {
  for (;;) {
    const first = 20_000 + Math.floor(Math.random() * (32_768 - 20_000 - n));
    let ok = true;
    for (let i = 0; i < n && ok; i++) ok = await canListen(first + i);
    if (ok) return first;
  }
}

/** The parts of @graftweb/rootstock-server/workerd the suite uses (imported from the built package). */
interface ServerWorkerd {
  workerdConfig(o: WorkerdOptions): string;
  workerdTopology(o: WorkerdOptions & { workers: number; runDir: string }): { name: string; role: string; config: string; port?: number; health?: string }[];
  workerdDirectories(o: WorkerdOptions): string[];
}
interface WorkerdOptions {
  port: number;
  host: string;
  dataDir: string;
  configDir: string;
  url: string;
  kek: string;
  operatorKey: string;
  workerScript: string;
  appOrigin?: string;
  breaker?: string;
}

const load = (specifier: string): Promise<unknown> => import(specifier);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Spawn workerd and wait until `ready` answers. */
async function spawnWorkerd(bin: string, configFile: string, ready: () => Promise<boolean>): Promise<ChildProcess> {
  const child = spawn(bin, ["serve", configFile, "--experimental"], { stdio: process.env.CONFORMANCE_VERBOSE ? ["ignore", "inherit", "inherit"] : "ignore" });
  const until = Date.now() + 20_000;
  for (;;) {
    if (await ready().catch(() => false)) return child;
    if (child.exitCode !== null || Date.now() > until) {
      child.kill();
      throw new Error(`workerd did not start (config ${configFile}); rerun with CONFORMANCE_VERBOSE=1`);
    }
    await sleep(150);
  }
}

const gatewayUp = (url: string) => fetch(url + "/").then(async (r) => ((await r.json().catch(() => null)) as { rootstock?: number } | null)?.rootstock === 1);

const healthy = (socketPath: string) =>
  new Promise<boolean>((resolve) => {
    const req = request({ socketPath, path: "/health" }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.once("error", () => resolve(false));
    req.end();
  });

/** A reverse proxy that sends each request to the next worker process in turn, as one in front of rootstock serve --workers would. */
function roundRobin(port: number, targets: number[]): Promise<Server> {
  let next = 0;
  const proxy = createHttpServer((req, res) => {
    const target = targets[next++ % targets.length]!;
    const out = request({ host: "127.0.0.1", port: target, path: req.url, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    out.once("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    req.pipe(out);
  });
  return new Promise((resolve) => proxy.listen(port, "127.0.0.1", () => resolve(proxy)));
}

/**
 * CONFORMANCE_TOPOLOGY=split: the platform split into processes as rootstock serve runs it (control,
 * sql, two workers), behind a round-robin proxy; otherwise one process.
 */
async function startWorkerd(): Promise<Target> {
  const require = createRequire(import.meta.url);
  const workerScript = require.resolve("@graftweb/rootstock-server/worker.js");
  const server = (await load("@graftweb/rootstock-server/workerd")) as ServerWorkerd;
  const { default: workerdBin } = (await load("workerd")) as { default: string };
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "rootstock-conformance-"));
  const url = `http://127.0.0.1:${port}`;
  const operatorKey = "op_" + randomBytes(24).toString("base64url");
  // App origins on *.localhost; the suite sends their requests to 127.0.0.1 with the Host header.
  const appOrigin = `http://{key}.localhost:${port}`;
  // The default circuit breaker, with cooldowns short enough to see the probes.
  const breaker = JSON.stringify({ cooldownSeconds: [2, 4] });
  const opts: WorkerdOptions = { port, host: "127.0.0.1", dataDir, configDir: dataDir, url, kek: randomBytes(32).toString("base64"), operatorKey, workerScript, appOrigin, breaker };
  for (const d of server.workerdDirectories(opts)) await mkdir(d, { recursive: true });
  const children: ChildProcess[] = [];
  let proxy: Server | undefined;
  const stop = async () => {
    proxy?.close();
    // Wait for the exits: deleting the test tenant leaves purges running that still write to dataDir.
    const exited = children.map((c) => (c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise((resolve) => c.once("exit", resolve))));
    for (const c of children) c.kill();
    // A process still draining connections from the others gets SIGKILL, as rootstock serve does.
    const timer = setTimeout(() => children.forEach((c) => c.kill("SIGKILL")), 2000);
    await Promise.all(exited);
    clearTimeout(timer);
    await rm(dataDir, { recursive: true, force: true });
  };
  try {
    if (process.env.CONFORMANCE_TOPOLOGY === "split") {
      const runDir = join(dataDir, "run");
      await mkdir(runDir, { mode: 0o700 });
      // The workers listen on consecutive ports; the proxy has the public one.
      const processes = server.workerdTopology({ ...opts, port: await consecutivePorts(2), workers: 2, runDir });
      for (const p of processes) {
        const configFile = join(dataDir, "workerd-" + p.name + ".capnp");
        await writeFile(configFile, p.config, { mode: 0o600 });
        children.push(await spawnWorkerd(workerdBin, configFile, p.health ? () => healthy(p.health!) : () => gatewayUp("http://127.0.0.1:" + p.port)));
      }
      proxy = await roundRobin(port, processes.filter((p) => p.port).map((p) => p.port!));
    } else {
      const configFile = join(dataDir, "workerd.capnp");
      await writeFile(configFile, server.workerdConfig(opts), { mode: 0o600 });
      children.push(await spawnWorkerd(workerdBin, configFile, () => gatewayUp(url)));
    }
  } catch (e) {
    await stop();
    throw e;
  }
  return { name: "workerd", url, operatorKey, appOrigin, stop };
}

export async function startTarget(): Promise<Target> {
  const url = process.env.CONFORMANCE_URL;
  if (!url) return startWorkerd();
  const operatorKey = process.env.CONFORMANCE_OPERATOR_KEY;
  if (!operatorKey) throw new Error("CONFORMANCE_URL needs CONFORMANCE_OPERATOR_KEY");
  const appOrigin = process.env.CONFORMANCE_APP_ORIGIN;
  return { name: "remote", url: url.replace(/\/+$/, ""), operatorKey, ...(appOrigin ? { appOrigin } : {}), stop: async () => {} };
}
