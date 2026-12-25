/*
 * Where the suite runs. With CONFORMANCE_URL and CONFORMANCE_OPERATOR_KEY set, against that
 * deployment (Cloudflare); otherwise against a fresh workerd process with a temporary data directory.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWorkerd } from "../../cli/src/serve.js";

export interface Target {
  name: "workerd" | "remote";
  url: string;
  operatorKey: string;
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

export async function startTarget(): Promise<Target> {
  const url = process.env.CONFORMANCE_URL;
  if (url) {
    const operatorKey = process.env.CONFORMANCE_OPERATOR_KEY;
    if (!operatorKey) throw new Error("CONFORMANCE_URL needs CONFORMANCE_OPERATOR_KEY");
    return { name: "remote", url: url.replace(/\/+$/, ""), operatorKey, stop: async () => {} };
  }
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "rootstock-conformance-"));
  const local = `http://127.0.0.1:${port}`;
  const running = await startWorkerd({ port, host: "127.0.0.1", dataDir, url: local, quiet: !process.env.CONFORMANCE_VERBOSE });
  return {
    name: "workerd",
    url: local,
    operatorKey: running.operatorKey,
    async stop() {
      running.stop();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
