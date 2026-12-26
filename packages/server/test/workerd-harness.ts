import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/*
 * Runs a test worker in a real workerd process: bundles the entry with esbuild, writes a config
 * with the platform's Durable Objects, a disk service for BLOBS and a worker loader, and serves
 * it on a free local port.
 */

const here = fileURLToPath(new URL(".", import.meta.url));
const protocol = join(here, "../../protocol/src/index.ts");

export interface Workerd {
  url: string;
  dir: string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

/** `replace`: imports whose path matches a pattern resolve to the given file instead (test doubles). */
export async function startWorkerd(options: { entry: string; replace?: [RegExp, string][]; vars?: Record<string, string> }): Promise<Workerd> {
  const dir = await mkdtemp(join(tmpdir(), "rootstock-workerd-"));
  await mkdir(join(dir, "blobs"));
  await mkdir(join(dir, "do"));
  const bundle = await build({
    entryPoints: [options.entry],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    write: false,
    external: ["cloudflare:*", "node:*"],
    alias: { "@graftweb/rootstock-protocol": protocol },
    plugins: [
      {
        name: "replace",
        setup(b) {
          for (const [pattern, file] of options.replace ?? []) b.onResolve({ filter: pattern }, () => ({ path: file }));
        },
      },
    ],
    logLevel: "silent",
  });
  await writeFile(join(dir, "worker.js"), bundle.outputFiles[0]!.text);
  const port = await freePort();
  const vars = Object.entries(options.vars ?? {})
    .map(([name, value]) => `(name = ${JSON.stringify(name)}, text = ${JSON.stringify(value)}),`)
    .join("\n    ");
  await writeFile(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .main),
    (name = "blobs", disk = (path = ${JSON.stringify(join(dir, "blobs"))}, writable = true)),
    (name = "do", disk = (path = ${JSON.stringify(join(dir, "do"))}, writable = true)),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:${port}", http = (), service = "main") ],
);
const main :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "worker.js") ],
  compatibilityDate = "2026-12-01",
  bindings = [
    (name = "SQL", durableObjectNamespace = "SqlObject"),
    (name = "KV", durableObjectNamespace = "KvObject"),
    (name = "APPSTATE", durableObjectNamespace = "AppStateObject"),
    (name = "QUEUES", durableObjectNamespace = "QueueObject"),
    (name = "BLOBS", service = "blobs"),
    (name = "LOADER", workerLoader = ()),
    ${vars}
  ],
  durableObjectNamespaces = [
    (className = "SqlObject", uniqueKey = "rootstock-sql", enableSql = true),
    (className = "KvObject", uniqueKey = "rootstock-kv", enableSql = true),
    (className = "AppStateObject", uniqueKey = "rootstock-appstate", enableSql = true),
    (className = "QueueObject", uniqueKey = "rootstock-queues", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do"),
);
`,
  );
  const url = `http://127.0.0.1:${port}`;
  const bin = join(here, "../../../node_modules/.bin/workerd");
  let child: ChildProcess | undefined;
  let log = "";

  async function start(): Promise<void> {
    child = spawn(bin, ["serve", join(dir, "config.capnp"), "--experimental"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.on("data", (d: Buffer) => (log += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (log += d.toString()));
    for (let i = 0; i < 100; i++) {
      try {
        await fetch(url + "/");
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    throw new Error("workerd did not start:\n" + log);
  }

  async function stopChild(): Promise<void> {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise((r) => child!.once("exit", r));
    child.kill("SIGTERM");
    await exited;
  }

  await start();
  return {
    url,
    dir,
    fetch: (path, init) => fetch(url + path, init),
    async restart() {
      await stopChild();
      await start();
    },
    async stop() {
      await stopChild();
      if (process.env.ROOTSTOCK_KEEP_WORKERD) console.log(log);
      await rm(dir, { recursive: true, force: true });
    },
  };
}
