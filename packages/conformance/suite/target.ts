/*
 * Where the suite runs. With CONFORMANCE_URL and CONFORMANCE_OPERATOR_KEY set, against that
 * deployment (Cloudflare); otherwise against a fresh workerd process with a temporary data
 * directory, configured the way rootstock serve configures it.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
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

/** The parts of @graftweb/rootstock-server/workerd the suite uses (imported from the built package). */
interface ServerWorkerd {
  workerdConfig(o: WorkerdOptions): string;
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
}

const load = (specifier: string): Promise<unknown> => import(specifier);

async function startWorkerd(): Promise<Target> {
  const require = createRequire(import.meta.url);
  const workerScript = require.resolve("@graftweb/rootstock-server/worker.js");
  const { workerdConfig, workerdDirectories } = (await load("@graftweb/rootstock-server/workerd")) as ServerWorkerd;
  const { default: workerdBin } = (await load("workerd")) as { default: string };
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "rootstock-conformance-"));
  const url = `http://127.0.0.1:${port}`;
  const operatorKey = "op_" + randomBytes(24).toString("base64url");
  // App origins on *.localhost; the suite sends their requests to 127.0.0.1 with the Host header.
  const appOrigin = `http://{key}.localhost:${port}`;
  const opts: WorkerdOptions = { port, host: "127.0.0.1", dataDir, configDir: dataDir, url, kek: randomBytes(32).toString("base64"), operatorKey, workerScript, appOrigin };
  for (const d of workerdDirectories(opts)) await mkdir(d, { recursive: true });
  const configFile = join(dataDir, "workerd.capnp");
  await writeFile(configFile, workerdConfig(opts), { mode: 0o600 });
  const child = spawn(workerdBin, ["serve", configFile, "--experimental"], { stdio: process.env.CONFORMANCE_VERBOSE ? ["ignore", "inherit", "inherit"] : "ignore" });
  const until = Date.now() + 20_000;
  for (;;) {
    const up = await fetch(url + "/").then(
      async (r) => ((await r.json().catch(() => null)) as { rootstock?: number } | null)?.rootstock === 1,
      () => false,
    );
    if (up) break;
    if (child.exitCode !== null || Date.now() > until) {
      child.kill();
      throw new Error(`workerd did not start (config ${configFile}); rerun with CONFORMANCE_VERBOSE=1`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    name: "workerd",
    url,
    operatorKey,
    appOrigin,
    async stop() {
      // Wait for the exit: deleting the test tenant leaves purges running that still write to dataDir.
      const exited = child.exitCode !== null ? Promise.resolve() : new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export async function startTarget(): Promise<Target> {
  const url = process.env.CONFORMANCE_URL;
  if (!url) return startWorkerd();
  const operatorKey = process.env.CONFORMANCE_OPERATOR_KEY;
  if (!operatorKey) throw new Error("CONFORMANCE_URL needs CONFORMANCE_OPERATOR_KEY");
  const appOrigin = process.env.CONFORMANCE_APP_ORIGIN;
  return { name: "remote", url: url.replace(/\/+$/, ""), operatorKey, ...(appOrigin ? { appOrigin } : {}), stop: async () => {} };
}
