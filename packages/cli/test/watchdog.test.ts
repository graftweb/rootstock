import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { supervise, type Probe, type WatchdogEvent } from "../src/watchdog.js";

/*
 * The watchdog against a stand-in for workerd: a node HTTP server that can be told to hang (a busy
 * loop, as an app's endless loop holds up workerd) or to exit.
 */

const FAKE = `
const http = require("node:http");
const server = http.createServer((req, res) => {
  if (req.url === "/hang") { res.end("ok"); setTimeout(() => { for (;;) {} }, 10); return; }
  if (req.url === "/exit") { res.end("ok"); setTimeout(() => process.exit(3), 10); return; }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ rootstock: 1 }));
});
server.listen(Number(process.env.PORT), "127.0.0.1");
`;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

async function setup(options: { failStarts?: number } = {}) {
  const port = await freePort();
  const url = "http://127.0.0.1:" + port;
  const events: WatchdogEvent[] = [];
  let failStarts = options.failStarts ?? 0;
  const start = async (): Promise<ChildProcess> => {
    if (failStarts > 0) {
      failStarts--;
      throw new Error("cannot start");
    }
    const child = spawn(process.execPath, ["-e", FAKE], { env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
      const up = await fetch(url + "/").then((r) => r.ok, () => false);
      if (up) return child;
      await new Promise((r) => setTimeout(r, 30));
    }
    child.kill("SIGKILL");
    throw new Error("fake did not start");
  };
  const probes: Probe[] = [
    {
      name: "GET /",
      async run(signal) {
        const r = await fetch(url + "/", { signal });
        if (((await r.json()) as { rootstock?: number }).rootstock !== 1) throw new Error("bad answer");
      },
    },
  ];
  // What the hooks saw: "started <pid>", "retiring <pid> <reason> <code>".
  const hooks: string[] = [];
  const sup = await supervise({
    start,
    probes,
    log: (e) => events.push(e),
    hooks: {
      started: (p) => void hooks.push("started " + p.pid),
      retiring: (p, why) => void hooks.push("retiring " + p.pid + " " + why.reason + (why.reason === "exited" ? " " + why.code : "")),
    },
    options: { intervalMs: 100, timeoutMs: 300, failures: 2, killGraceMs: 200, backoff: { initialMs: 50, maxMs: 200, resetAfterMs: 10_000 }, maxStartFailures: 3 },
  });
  return { sup, events, url, hooks };
}

async function until(fn: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const kinds = (events: WatchdogEvent[]) => events.map((e) => e.event);

describe("watchdog", () => {
  it("restarts a process that stops answering", async () => {
    const { sup, events, url, hooks } = await setup();
    const first = sup.child.pid;
    await fetch(url + "/hang");
    await until(() => sup.restarts === 1 && kinds(events).filter((k) => k === "started").length === 2);
    expect(sup.child.pid).not.toBe(first);
    // The hooks see the old process before it is killed, then the new one once it answers.
    expect(hooks).toEqual(["started " + first, "retiring " + first + " unresponsive", "started " + sup.child.pid]);
    expect(kinds(events)).toEqual(expect.arrayContaining(["probe-failed", "unresponsive", "restarting"]));
    const restarting = events.find((e) => e.event === "restarting");
    expect(restarting).toMatchObject({ reason: "unresponsive", delayMs: 0 });
    expect(((await (await fetch(url + "/")).json()) as { rootstock: number }).rootstock).toBe(1);
    expect(await sup.stop()).toBe(0);
    expect(kinds(events).at(-1)).toBe("stopped");
  }, 20_000);

  it("restarts a process that exits, with a backoff", async () => {
    const { sup, events, url, hooks } = await setup();
    const first = sup.child.pid;
    await fetch(url + "/exit");
    await until(() => sup.restarts === 1 && kinds(events).filter((k) => k === "started").length === 2);
    expect(events.find((e) => e.event === "exited")).toMatchObject({ code: 3 });
    expect(hooks).toEqual(["started " + first, "retiring " + first + " exited 3", "started " + sup.child.pid]);
    expect(events.find((e) => e.event === "restarting")).toMatchObject({ reason: "exited", delayMs: 50 });
    await fetch(url + "/exit");
    await until(() => sup.restarts === 2 && kinds(events).filter((k) => k === "started").length === 3);
    expect(events.filter((e) => e.event === "restarting").at(-1)).toMatchObject({ delayMs: 100 });
    await sup.stop();
  }, 20_000);

  it("does not restart after stop", async () => {
    const { sup, events } = await setup();
    const child = sup.child;
    await sup.stop();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(kinds(events)).toEqual(["started", "stopped"]);
  });
});

describe("watchdog start failures", () => {
  it("gives up after maxStartFailures and resolves done with 1", async () => {
    const port = await freePort();
    const events: WatchdogEvent[] = [];
    let starts = 0;
    const url = "http://127.0.0.1:" + port;
    const sup = await supervise({
      async start() {
        if (starts++ > 0) throw new Error("broken config");
        return spawn(process.execPath, ["-e", "setTimeout(() => process.exit(1), 50)"], { stdio: "ignore", env: { ...process.env, PORT: String(port) } });
      },
      probes: [{ name: "GET " + url, run: async () => {} }],
      log: (e) => events.push(e),
      options: { intervalMs: 1000, backoff: { initialMs: 10, maxMs: 20, resetAfterMs: 10_000 }, maxStartFailures: 3 },
    });
    expect(await sup.done).toBe(1);
    expect(kinds(events).filter((k) => k === "start-failed")).toHaveLength(3);
    expect(kinds(events).at(-1)).toBe("gave-up");
  });
});
