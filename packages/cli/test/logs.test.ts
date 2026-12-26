import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdminClient, createOperatorClient, generateSigningKey, signAdminJwt, type SigningKey } from "@graftweb/rootstock-host";
import type { LogEntry } from "@graftweb/rootstock-protocol";
import { deploy } from "../src/deploy.js";
import { followLogs, formatEntry, formatLogLine, runLogs } from "../src/logs.js";
import { startWorkerd, type Running } from "../src/serve.js";

const at = Date.UTC(2026, 11, 26, 6, 1, 2, 345);

describe("log lines", () => {
  it("formats each kind of entry", () => {
    const base = { id: "1", at, requestId: "0123456789abcdef", deployment: "d1" };
    expect(formatEntry({ ...base, type: "request", method: "GET", path: "/notes", status: 200, wallMs: 3, principal: "client" })).toBe("2026-12-26T06:01:02.345Z GET /notes 200 3ms client  #01234567");
    expect(formatEntry({ ...base, type: "request", method: "POST", path: "/x", status: 429, wallMs: 0, code: "E_RATE_LIMITED", via: "com.acme.crm" })).toBe("2026-12-26T06:01:02.345Z POST /x 429 0ms E_RATE_LIMITED (from com.acme.crm)  #01234567");
    expect(formatEntry({ ...base, type: "event", event: "queue", status: 500, wallMs: 12, error: "boom" })).toBe("2026-12-26T06:01:02.345Z event queue 500 12ms boom  #01234567");
    expect(formatEntry({ id: "2", at, type: "console", level: "warn", message: "careful" })).toBe("2026-12-26T06:01:02.345Z warn: careful");
    expect(formatEntry({ id: "3", at, type: "exception", level: "error", message: "Error: boom" }, { app: "com.acme.x" })).toBe("2026-12-26T06:01:02.345Z com.acme.x exception: Error: boom");
    expect(formatEntry({ id: "2", at, type: "console", level: "log", message: "hi" }, { time: "clock" })).toMatch(/^\d\d:\d\d:\d\d\.345 log: hi$/);
  });

  it("formats workerd's log lines for dev and passes the rest through", () => {
    const line = JSON.stringify({ rootstock: "log", tenantId: "dev", appId: "com.acme.notes", type: "console", level: "log", message: "hi", at });
    expect(formatLogLine(line, "com.acme.notes")).toMatch(/^\d\d:\d\d:\d\d\.345 log: hi$/);
    expect(formatLogLine(line, "com.acme.other")).toMatch(/ com\.acme\.notes log: hi$/);
    expect(formatLogLine("Listening on http://127.0.0.1:8787")).toBe("Listening on http://127.0.0.1:8787");
    expect(formatLogLine('{"rootstock":"log", broken')).toBe('{"rootstock":"log", broken');
  });
});

/* Against a real workerd. Needs the server built (npm run build), as rootstock serve does. */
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
const lines: string[] = [];
const APP = "com.test.logs";
afterAll(async () => {
  run?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

let hostKey: SigningKey;
/** A request to the app as the host, with an admin JWT (a static admin key opens /v1 only). */
const call = async (path: string) => fetch(url + "/t1/" + APP + path, { headers: { authorization: "Bearer " + (await signAdminJwt(hostKey, { tenantId: "t1", url })) } });

describe.skipIf(!built)("rootstock logs with workerd", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "rootstock-logs-"));
    const port = await freePort();
    url = "http://127.0.0.1:" + port;
    run = await startWorkerd({ port, host: "127.0.0.1", dataDir: join(dir, "data"), url, adminKeys: "t1:key1", onLine: (l) => lines.push(l) });
    const { key, publicJwk } = await generateSigningKey("EdDSA");
    hostKey = key;
    await createOperatorClient({ url, operatorKey: run.operatorKey }).putTenant("t1", { issuer: "https://host.test", jwks: { keys: [publicJwk] } });
    const src = join(dir, "app");
    await mkdir(join(src, "server"), { recursive: true });
    await writeFile(join(src, "rootstock.json"), JSON.stringify({ rootstock: 1, id: APP, version: "1.0.0", compatibilityDate: "2026-12-01" }));
    await writeFile(join(src, "server/index.js"), 'export default { fetch(r) { console.log("saw " + new URL(r.url).pathname); return new Response("ok"); } };\n');
    await deploy({ url, key: "key1", tenant: "t1", source: src });
  }, 30_000);

  it("prints the newest entries", async () => {
    await call("/one");
    let printed: LogEntry[] = [];
    const saw = (e: LogEntry) => e.type === "console" && e.message === "saw /one";
    for (let i = 0; i < 30 && !printed.some(saw); i++) {
      await new Promise((r) => setTimeout(r, 100));
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(await runLogs(["--app", APP, "--json", "--url", url, "--key", "key1", "--tenant", "t1"])).toBe(0);
        printed = log.mock.calls.map((c) => JSON.parse(String(c[0])) as LogEntry);
      } finally {
        log.mockRestore();
      }
    }
    expect(printed.find((e) => e.type === "request")).toMatchObject({ method: "GET", path: "/one", status: 200 });
    expect(printed.find(saw)).toMatchObject({ level: "log", message: "saw /one" });
    await expect(runLogs(["--app", APP, "--limit", "0", "--url", url, "--key", "key1"])).rejects.toThrow(/--limit/);
    await expect(runLogs(["--app", APP, "--type", "x", "--url", url, "--key", "key1"])).rejects.toThrow(/--type/);
  });

  it("follows the log", async () => {
    const client = createAdminClient({ url, tenantId: "t1", apiKey: "key1" });
    const seen: LogEntry[] = [];
    const stop = new AbortController();
    const done = followLogs(client, APP, {
      query: { limit: 1, type: "console" },
      follow: true,
      intervalMs: 100,
      signal: stop.signal,
      print: (e) => {
        seen.push(e);
        if (e.type === "console" && e.message === "saw /two") stop.abort();
      },
    });
    await new Promise((r) => setTimeout(r, 200));
    await call("/two");
    await done;
    expect(seen.every((e) => e.type === "console")).toBe(true);
    expect(seen.at(-1)).toMatchObject({ message: "saw /two" });
  });

  it("hands workerd's stdout lines to onLine", () => {
    const entries = lines.filter((l) => l.startsWith('{"rootstock":"log"')).map((l) => JSON.parse(l) as { appId: string; type: string });
    expect(entries.some((e) => e.appId === APP && e.type === "request")).toBe(true);
  });
});
