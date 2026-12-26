import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { startWorkerd } from "../src/serve.js";

/*
 * A workerd started by the rootstock command dies with it, even when the command is killed outright (SIGKILL), so
 * that no orphan keeps the port and the data directory. Needs the CLI and the server built (npm run build).
 */

const dist = fileURLToPath(new URL("../dist/serve.js", import.meta.url));
const built = existsSync(dist) && existsSync(fileURLToPath(new URL("../../server/dist/worker.js", import.meta.url)));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** Whether a process runs: it exists and is not a zombie waiting for a parent to reap it. */
function running(pid: number): boolean {
  try {
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
  } catch {
    return false;
  }
}

let dir: string | undefined;
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe.skipIf(!built)("reaper", () => {
  it("kills workerd when the command that started it is killed", async () => {
    dir = await mkdtemp(join(tmpdir(), "rootstock-reaper-"));
    const port = await freePort();
    const script = join(dir, "run.mjs");
    await writeFile(
      script,
      `import { startWorkerd } from ${JSON.stringify(dist)};
const run = await startWorkerd({ port: ${port}, host: "127.0.0.1", dataDir: ${JSON.stringify(join(dir, "data"))}, url: "http://127.0.0.1:${port}", quiet: true });
console.log("pid " + run.child.pid);
setInterval(() => {}, 1000);
`,
    );
    const command = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
    const pid = await new Promise<number>((resolve, reject) => {
      command.stdout!.on("data", (chunk: Buffer) => {
        const m = /pid (\d+)/.exec(chunk.toString());
        if (m) resolve(Number(m[1]));
      });
      command.once("exit", () => reject(new Error("the command exited first")));
    });
    expect(running(pid)).toBe(true);
    command.kill("SIGKILL");
    let gone = false;
    for (let i = 0; i < 50 && !gone; i++) {
      await new Promise((r) => setTimeout(r, 100));
      gone = !running(pid);
    }
    expect(gone).toBe(true);
  }, 30_000);

  it("says why workerd did not start", async () => {
    const port = await freePort();
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(port, "127.0.0.1", resolve));
    try {
      const data = await mkdtemp(join(tmpdir(), "rootstock-start-"));
      const started = startWorkerd({ port, host: "127.0.0.1", dataDir: data, url: "http://127.0.0.1:" + port, quiet: true, split: false });
      // workerd reports the failed bind and keeps running; the start gives up after its deadline, with workerd's words.
      await expect(started).rejects.toThrow(/workerd did not start.*address already in use/i);
      await rm(data, { recursive: true, force: true });
    } finally {
      taken.close();
    }
  }, 40_000);
});
