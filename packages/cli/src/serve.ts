/*
 * rootstock serve and rootstock dev: the platform worker on workerd, with a data directory.
 *
 * serve  starts workerd with the configuration @graftweb/rootstock-server generates: by default the platform split
 *        into processes (control, sql, --workers N workers), each under its own watchdog; --single-process runs one.
 * dev    does the same with a local tenant, then builds and deploys the source directory on every change, grants
 *        it what it asks for, and runs a local host: POST /token signs a user assertion with the tenant's key
 *        and exchanges it for an access token; /apps/<appId>/<path> forwards a request with such a token.
 *        --reset deletes the local data first, for when an applied migration was edited. One process unless --split.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { RootstockApiError, createOperatorClient, createTokenClient, generateSigningKey, importSigningKey, type AdminClient, type SigningPublicJwk, type TokenClient } from "@graftweb/rootstock-host";
import { appOrigin, appUrl, parseAppOriginTemplate, type AppSuspension, type Permission, type StrikeRequest } from "@graftweb/rootstock-protocol";
import { scheduleBackups } from "./backup.js";
import { readManifest } from "./build.js";
import { admin, adminClient } from "./admin.js";
import { deploy } from "./deploy.js";
import { formatLogLine } from "./logs.js";
import { trackInflight, type InflightTracker } from "./inflight.js";
import { reap } from "./reaper.js";
import { CliError, formatIssues } from "./report.js";
import { TYPES_FILE, writeTypes } from "./types.js";
import { logWatchdog, supervise, type Probe, type Supervised, type WatchdogEvent, type WatchdogHooks, type WatchdogOptions } from "./watchdog.js";

/** @graftweb/rootstock-server/workerd */
interface WorkerdOptions {
  port: number;
  host?: string;
  dataDir: string;
  /** The directory of the configuration file: embed paths are relative to it. */
  configDir: string;
  blobDir?: string;
  url: string;
  kek: string;
  adminKeys?: string;
  operatorKey?: string;
  authCacheMs?: number;
  retentionDays?: string;
  workerScript: string;
  clientIpHeader?: string;
  rateLimits?: string;
  inflightLog?: boolean;
  breaker?: string;
  appOrigin?: string;
  largeOps?: number;
}
interface WorkerdProcess {
  name: string;
  role: "control" | "sql" | "worker";
  config: string;
  port?: number;
  health?: string;
  sockets: string[];
}
interface ServerWorkerd {
  workerdConfig(opts: WorkerdOptions): string;
  workerdTopology(opts: WorkerdOptions & { workers: number; runDir: string }): WorkerdProcess[];
  topologySockets(runDir: string, workers: number): { state: Record<"control" | "sql", { calls: string; health: string }>; events: string[] };
  /** Directories workerd needs to exist before it starts. */
  workerdDirectories(opts: Pick<WorkerdOptions, "dataDir" | "blobDir">): string[];
}

async function importOptional<T>(specifier: string, what: string): Promise<T> {
  try {
    return (await import(specifier)) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") throw new CliError(what + " needs " + specifier.replace(/\/[^/]*$/, "").replace(/^(@[^/]+\/[^/]+).*/, "$1"), [], "npm install " + specifier.replace(/^(@[^/]+\/[^/]+).*/, "$1"));
    throw e;
  }
}

/** A secret kept in the data directory: generated on first use, readable by the owner only. */
async function persisted(file: string, make: () => string): Promise<string> {
  if (existsSync(file)) return (await readFile(file, "utf8")).trim();
  const value = make();
  await writeFile(file, value + "\n", { mode: 0o600 });
  await chmod(file, 0o600);
  return value;
}

export interface ServeOptions {
  port: number;
  host: string;
  dataDir: string;
  url: string;
  adminKeys?: string;
  operatorKey?: string;
  /** App origins: a template such as "http://{key}.localhost:8787" (ROOTSTOCK_APP_ORIGIN). */
  appOrigin?: string;
  /** ROOTSTOCK_RETENTION_DAYS. */
  retentionDays?: string;
  /**
   * Split the platform into processes: a control process (registry, auth, KV, app state, logs and
   * rate-limit objects), an SQL process (apps' SQL databases) and `workers` worker processes (the
   * gateway and app isolates) on ports port … port + workers - 1. Without it (and without
   * workers), one process.
   */
  split?: boolean;
  /** Worker processes when split. Default 1; more than 1 implies split. */
  workers?: number;
  /** Inherit workerd's output (default) or keep it quiet. */
  quiet?: boolean;
  /** Each line workerd writes to stdout, except the platform's in-flight lines. Default: write it to stdout (unless quiet). */
  onLine?: (line: string) => void;
}

export interface Running {
  url: string;
  operatorKey: string;
  /** The process, or the first worker process when split. */
  child: ChildProcess;
  /** Every process, by name ("workerd", or "control", "sql", "worker-0", …). */
  children: Record<string, ChildProcess>;
  /** Stop every process; resolves once they exited (SIGKILL for one still draining after 2 s). */
  stop(): Promise<void>;
}

/** One workerd process to start. */
interface Prepared {
  /** "workerd" in one process; else "control", "sql", "worker-0", … */
  name: string;
  bin: string;
  configFile: string;
  /** Unix sockets it listens on, deleted before it starts (a killed process leaves them behind). */
  sockets: string[];
  /** Whether it answers (readiness, after a start). */
  ready(): Promise<boolean>;
  /** The watchdog's probes. */
  probes: Probe[];
  /** The platform logs app invocations on stdout (for the watchdog). */
  inflight: boolean;
}

interface Platform {
  operatorKey: string;
  /** Where the gateway answers locally: one URL, or one per worker process. */
  locals: string[];
  /** In start order. */
  processes: Prepared[];
}

/** A readiness check that takes longer fails (something else may hold the port and never answer). */
const READY_TIMEOUT_MS = 2000;

/** Unix socket paths longer than this do not fit in sockaddr_un on every system. */
const MAX_SOCKET_PATH = 100;

/** The directory of the processes' Unix sockets: <data>/run, or one under /tmp when that path is too long. */
async function runDirectory(server: ServerWorkerd, dataDir: string, workers: number): Promise<string> {
  const fits = (dir: string) => {
    const s = server.topologySockets(dir, workers);
    return [...Object.values(s.state).flatMap((p) => [p.calls, p.health]), ...s.events].every((p) => Buffer.byteLength(p) <= MAX_SOCKET_PATH);
  };
  let dir = join(dataDir, "run");
  if (!fits(dir)) dir = join("/tmp", "rootstock-" + createHash("sha256").update(dataDir).digest("hex").slice(0, 16));
  if (!fits(dir)) throw new CliError("the socket directory " + dir + " is too long", []);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  return dir;
}

/** GET a path over a Unix socket; resolves to the status. */
function unixGet(socketPath: string, path: string, signal?: AbortSignal): Promise<number> {
  return new Promise((ok, fail) => {
    const req = httpRequest({ socketPath, path, method: "GET", ...(signal ? { signal } : {}) }, (res) => {
      res.resume();
      res.once("end", () => ok(res.statusCode ?? 0));
      res.once("error", fail);
    });
    req.once("error", fail);
    req.end();
  });
}

const gatewayUp = async (local: string, signal?: AbortSignal) => {
  const r = await fetch(local + "/", signal ? { signal } : {});
  return ((await r.json().catch(() => null)) as { rootstock?: number } | null)?.rootstock === 1;
};

async function prepare(o: ServeOptions, inflight = false): Promise<Platform> {
  const server = await importOptional<ServerWorkerd>("@graftweb/rootstock-server/workerd", "rootstock serve");
  // createRequire rather than import.meta.resolve, which test runners that transform modules lack.
  const workerScript = createRequire(import.meta.url).resolve("@graftweb/rootstock-server/worker.js");
  // A CommonJS module: its exports object is the default export, and the binary's path is its default.
  const wd = await importOptional<{ default: string | { default: string } }>("workerd", "rootstock serve");
  const bin = typeof wd.default === "string" ? wd.default : wd.default.default;
  await mkdir(o.dataDir, { recursive: true });
  const kek = process.env.ROOTSTOCK_KEK ?? (await persisted(join(o.dataDir, "kek"), () => randomBytes(32).toString("base64")));
  const operatorKey = o.operatorKey ?? process.env.ROOTSTOCK_OPERATOR_KEY ?? (await persisted(join(o.dataDir, "operator-key"), () => "op_" + randomBytes(24).toString("base64url")));
  const dataDir = resolve(o.dataDir);
  const cacheMs = process.env.ROOTSTOCK_AUTH_CACHE_MS;
  if (cacheMs !== undefined && !/^\d+$/.test(cacheMs.trim())) throw new CliError("ROOTSTOCK_AUTH_CACHE_MS must be a whole number of milliseconds");
  const opts: WorkerdOptions = {
    port: o.port,
    host: o.host,
    dataDir,
    configDir: dataDir,
    url: o.url,
    kek,
    operatorKey,
    workerScript,
    ...(o.adminKeys ? { adminKeys: o.adminKeys } : {}),
    ...(inflight ? { inflightLog: true } : {}),
    ...(cacheMs !== undefined ? { authCacheMs: Number(cacheMs) } : {}),
    ...(o.retentionDays !== undefined ? { retentionDays: o.retentionDays } : {}),
  };
  // Behind a reverse proxy: the header it sets to the client's address, and limit overrides.
  if (process.env.ROOTSTOCK_CLIENT_IP_HEADER) opts.clientIpHeader = process.env.ROOTSTOCK_CLIENT_IP_HEADER;
  if (process.env.ROOTSTOCK_RATE_LIMITS) opts.rateLimits = process.env.ROOTSTOCK_RATE_LIMITS;
  if (process.env.ROOTSTOCK_BREAKER) opts.breaker = process.env.ROOTSTOCK_BREAKER;
  if (process.env.ROOTSTOCK_LARGE_OPS) opts.largeOps = Number(process.env.ROOTSTOCK_LARGE_OPS);
  if (o.appOrigin) opts.appOrigin = o.appOrigin;
  for (const d of server.workerdDirectories(opts)) await mkdir(d, { recursive: true });
  const h = o.host === "0.0.0.0" || o.host === "::" ? "127.0.0.1" : o.host.includes(":") ? "[" + o.host + "]" : o.host;
  const localAt = (port: number) => "http://" + h + ":" + port;
  const workers = o.workers ?? 1;
  if (!Number.isInteger(workers) || workers < 1) throw new CliError("--workers must be a positive integer", []);

  if (!o.split && workers === 1) {
    const configFile = join(dataDir, "workerd.capnp");
    await writeFile(configFile, server.workerdConfig(opts), { mode: 0o600 });
    const local = localAt(o.port);
    return { operatorKey, locals: [local], processes: [{ name: "workerd", bin, configFile, sockets: [], ready: () => gatewayUp(local, AbortSignal.timeout(READY_TIMEOUT_MS)), probes: workerdProbes(local), inflight }] };
  }

  const runDir = await runDirectory(server, dataDir, workers);
  const processes: Prepared[] = [];
  const locals: string[] = [];
  for (const p of server.workerdTopology({ ...opts, workers, runDir })) {
    const configFile = join(dataDir, "workerd-" + p.name + ".capnp");
    await writeFile(configFile, p.config, { mode: 0o600 });
    const base = { name: p.name, bin, configFile, sockets: p.sockets, inflight };
    if (p.role === "worker") {
      const local = localAt(p.port!);
      locals.push(local);
      // Only the gateway's own answer: a worker must not be restarted because a state process is stuck.
      processes.push({ ...base, ready: () => gatewayUp(local, AbortSignal.timeout(READY_TIMEOUT_MS)), probes: [gatewayProbe(local)] });
    } else {
      const health = p.health!;
      processes.push({
        ...base,
        ready: async () => (await unixGet(health, "/health", AbortSignal.timeout(READY_TIMEOUT_MS)).catch(() => 0)) === 200,
        probes: [
          {
            name: "GET /health (" + p.name + ")",
            async run(signal) {
              const status = await unixGet(health, "/health", signal);
              if (status !== 200) throw new Error("status " + status);
            },
          },
        ],
      });
    }
  }
  return { operatorKey, locals, processes };
}

/** Keep the last lines a child writes to stderr (passing every chunk on to `forward`); returns them joined. */
function lastLines(child: ChildProcess, forward?: (chunk: Buffer) => void, keep = 10): () => string {
  const lines: string[] = [];
  let partial = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    forward?.(chunk);
    const parts = (partial + chunk.toString("utf8")).split("\n");
    partial = parts.pop() ?? "";
    for (const line of parts) if (line.trim()) lines.push(line.slice(0, 500));
    lines.splice(0, Math.max(0, lines.length - keep));
  });
  return () => [...lines, ...(partial.trim() ? [partial.slice(0, 500)] : [])].slice(-keep).join(" | ");
}

/** What each workerd process had in flight, by process. */
const trackers = new WeakMap<ChildProcess, InflightTracker>();

/** Spawn workerd and wait until it answers. */
async function launch(p: Prepared, o: Pick<ServeOptions, "quiet" | "onLine">): Promise<ChildProcess> {
  for (const s of p.sockets) await rm(s, { force: true });
  // With the in-flight log or onLine, stdout is read here: the platform's in-flight lines are kept, the rest passed on.
  const read = p.inflight || o.onLine !== undefined;
  // stderr is read here too, passed on unless quiet, so that a start that fails can say why.
  const child = spawn(p.bin, ["serve", p.configFile, "--experimental"], { stdio: ["ignore", read ? "pipe" : o.quiet ? "ignore" : "inherit", "pipe"] });
  reap(child);
  const said = lastLines(child, o.quiet ? undefined : (chunk) => process.stderr.write(chunk));
  if (read) {
    const tracker = trackInflight(child, o.onLine ?? (o.quiet ? undefined : (line) => process.stdout.write(line + "\n")));
    if (p.inflight) trackers.set(child, tracker);
  }
  const exited = new Promise<number>((r) => child.once("exit", (code) => r(code ?? 1)));
  const until = Date.now() + 15_000;
  for (;;) {
    const up = await p.ready().catch(() => false);
    if (up) return child;
    if (child.exitCode !== null || Date.now() > until) {
      child.kill("SIGKILL");
      const which = p.name === "workerd" ? "workerd" : "workerd (" + p.name + ")";
      const code = child.exitCode !== null ? " (exit " + (await exited) + ")" : "";
      const output = said();
      throw new CliError(which + " did not start" + code + (output ? ": " + output : ""), [], "The configuration is " + p.configFile + ".");
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** The platform's processes in order, without a watchdog (tests and tools that manage them themselves). */
export async function startWorkerd(o: ServeOptions): Promise<Running> {
  const plat = await prepare(o);
  const children: Record<string, ChildProcess> = {};
  const stop = async () => {
    const all = Object.values(children);
    const exited = all.map((c) => (c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise<void>((r) => c.once("exit", () => r()))));
    for (const c of all) c.kill();
    const timer = setTimeout(() => all.forEach((c) => c.kill("SIGKILL")), 2000);
    await Promise.all(exited);
    clearTimeout(timer);
  };
  try {
    for (const p of plat.processes) children[p.name] = await launch(p, o);
  } catch (e) {
    await stop();
    throw e;
  }
  const first = children.workerd ?? children["worker-0"]!;
  return { url: o.url, operatorKey: plat.operatorKey, child: first, children, stop };
}

function gatewayProbe(local: string): Probe {
  return {
    name: "GET /",
    async run(signal) {
      if (!(await gatewayUp(local, signal))) throw new Error("not the gateway's answer");
    },
  };
}

/**
 * The watchdog's probes of one process: the gateway's readiness answer, and the JWKS, which goes
 * through a Durable Object, so a process whose request thread or storage is stuck fails too.
 */
export function workerdProbes(local: string): Probe[] {
  return [
    gatewayProbe(local),
    {
      name: "GET /.well-known/jwks.json",
      async run(signal) {
        const r = await fetch(local + "/.well-known/jwks.json", { signal });
        await r.arrayBuffer();
        if (!r.ok) throw new Error("status " + r.status);
      },
    },
  ];
}

export interface SupervisedWorkerd {
  url: string;
  operatorKey: string;
  /** Resolves with the exit code: 0 after stop(), 1 when the watchdog gave up. */
  done: Promise<number>;
  stop(): Promise<number>;
}

/** Exits that are a crash rather than someone stopping workerd. */
function crashed(code: number | null, signal: string | null): boolean {
  if (signal) return !["SIGTERM", "SIGINT", "SIGHUP"].includes(signal);
  return code !== null && code !== 0;
}

/** The operator API's strike, through the first worker process that can be reached. */
function striker(locals: string[], operatorKey: string): (tenantId: string, appId: string, request: StrikeRequest) => Promise<AppSuspension> {
  const clients = locals.map((url) => createOperatorClient({ url, operatorKey }));
  return async (tenantId, appId, request) => {
    let failure: unknown;
    for (const c of clients) {
      try {
        return await c.strike(tenantId, appId, request);
      } catch (e) {
        // An answer is final; only a process that cannot be reached passes the strike on.
        if (e instanceof RootstockApiError) throw e;
        failure = e;
      }
    }
    throw failure;
  };
}

/**
 * The watchdog's attribution: when a process is replaced after it stopped answering or crashed, the
 * most recent app invocation (or call to an app's objects) that never ended is blamed. Once the next
 * process answers, the restart is reported to the platform as a strike against that app (operator
 * API), whose circuit breaker takes the app offline when it keeps causing restarts.
 */
function attribution(strike: ReturnType<typeof striker>, log: (event: WatchdogEvent) => void): WatchdogHooks {
  let pending: { pid: number; tracker: InflightTracker; reason: string; at: number } | undefined;
  return {
    retiring(proc, why) {
      const tracker = trackers.get(proc);
      if (!tracker || (why.reason === "exited" && !crashed(why.code, why.signal))) return;
      pending = { pid: proc.pid ?? 0, tracker, reason: why.reason === "unresponsive" ? "workerd stopped answering" : "workerd crashed (" + (why.signal ?? "exit " + why.code) + ")", at: Date.now() };
    },
    started() {
      const p = pending;
      pending = undefined;
      // Read now, not at the exit: by now the dead process's output has been read to its end.
      const suspect = p?.tracker.suspect();
      if (!p || !suspect) return;
      const runningMs = p.at - suspect.startedAt;
      log({ event: "attributed", pid: p.pid, tenantId: suspect.tenantId, appId: suspect.appId, ...(suspect.deployment ? { deployment: suspect.deployment } : {}), requestId: suspect.requestId, kind: suspect.kind, runningMs, inflight: p.tracker.inflight().length });
      const what = suspect.kind === "request" ? "a request" : suspect.kind.includes(".") ? "a call to its " + suspect.kind : "a " + suspect.kind + " event";
      const cause = p.reason + " while " + what + " had been running for " + Math.round(runningMs / 1000) + " s";
      strike(suspect.tenantId, suspect.appId, { kind: "restart", ...(suspect.deployment ? { deployment: suspect.deployment } : {}), ...(suspect.requestId ? { requestId: suspect.requestId } : {}), cause }).then(
        (state) => {
          if (state.suspended) log({ event: "suspended", tenantId: suspect.tenantId, appId: suspect.appId, deployment: state.suspended.deployment, restarts: state.strikes.filter((s) => s.kind === "restart").length });
        },
        (e: unknown) => log({ event: "strike-failed", tenantId: suspect.tenantId, appId: suspect.appId, error: e instanceof Error ? e.message : String(e) }),
      );
    },
  };
}

/**
 * workerd under the watchdog (rootstock serve and dev), each process with its own: a stuck process
 * is restarted alone. `watchdog: false` only restarts nothing.
 */
export async function superviseWorkerd(o: ServeOptions & { watchdog?: Partial<WatchdogOptions> | false; log?: (event: WatchdogEvent) => void }): Promise<SupervisedWorkerd> {
  if (o.watchdog === false) {
    const run = await startWorkerd(o);
    const exits = Object.values(run.children).map((c) => new Promise<number>((r) => (c.exitCode !== null ? r(c.exitCode) : c.once("exit", (code) => r(code ?? 0)))));
    const done = Promise.all(exits).then((codes) => Math.max(...codes));
    return { url: o.url, operatorKey: run.operatorKey, done, stop: async () => (await run.stop(), done) };
  }
  const plat = await prepare(o, true);
  const log = o.log ?? logWatchdog;
  const strike = striker(plat.locals, plat.operatorKey);
  const sups: Supervised[] = [];
  const stopAll = async () => {
    // Workers first, so that nothing reaches the state processes once they are gone; each group at once.
    const workers = sups.filter((_, i) => plat.processes[i]!.name.startsWith("worker-") || plat.processes[i]!.name === "workerd");
    const state = sups.filter((s) => !workers.includes(s));
    const codes = [...(await Promise.all(workers.map((s) => s.stop()))), ...(await Promise.all(state.map((s) => s.stop())))];
    return Math.max(0, ...codes);
  };
  try {
    for (const p of plat.processes) {
      const tagged = p.name === "workerd" ? log : (e: WatchdogEvent) => log({ ...e, process: p.name });
      sups.push(await supervise({ start: () => launch(p, o), probes: p.probes, options: o.watchdog ?? {}, log: tagged, hooks: attribution(strike, tagged) }));
    }
  } catch (e) {
    await stopAll();
    throw e;
  }
  // When the watchdog gives up on one process, the platform stops.
  const done = Promise.race(sups.map((s) => s.done)).then(async (code) => Math.max(code, await stopAll()));
  return { url: o.url, operatorKey: plat.operatorKey, done, stop: async () => (await stopAll(), done) };
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** dev: grant the app every resource and everything its active deployment asks for. Development only. */
async function grantAll(client: AdminClient, url: string, appId: string, bindings: string[]): Promise<void> {
  if (bindings.length) await admin("grant resources", url, client.putResources(appId, bindings.map((binding) => ({ binding, granted: true }))));
  const ar = await admin("auth-requests", url, client.authRequests(appId));
  const net: Permission[] = ar.requested.egress.map((o) => ({ resource: "net:" + o, access: ["fetch"] }));
  const pub: Permission[] = ar.requested.public.map((p) => ({ resource: "public:" + p, access: ["anonymous"] }));
  const grant = { appPermissions: [...ar.requested.app, ...net, ...pub], delegable: ar.requested.delegate, offline: ar.requested.offline, basedOnManifest: ar.manifestHash, note: "rootstock dev" };
  await admin("grant", url, client.putGrant(appId, grant, ar.grant ? { ifMatch: ar.grant.revision } : {}));
}

/** KEY=VALUE lines of .dev.vars, set as the app's secrets in dev. */
async function devSecrets(dir: string): Promise<Record<string, string>> {
  const file = join(dir, ".dev.vars");
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trimStart().startsWith("#")) out[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1");
  }
  return out;
}

export interface LocalHost {
  url: string;
  close(): void;
}

/**
 * The local host: what a host backend does, for development. Binds to loopback only; it hands out tokens to
 * whoever asks.
 */
export function startLocalHost(o: {
  port: number;
  gateway: string;
  tenant: string;
  issuer: string;
  tokens: TokenClient;
  user: string;
  scope: string;
  log?: boolean;
}): Promise<LocalHost> {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*", "access-control-expose-headers": "*" };
  const server = createServer(async (req, res) => {
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
    try {
      const u = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "OPTIONS") return res.writeHead(204).end();
      if (u.pathname === "/" && req.method === "GET") {
        return json(res, 200, { gateway: o.gateway.replace(/\/+$/, "") + "/" + o.tenant, tenant: o.tenant, issuer: o.issuer, user: o.user, token: "POST /token", proxy: "/apps/<appId>/<path>" });
      }
      if (u.pathname === "/token" && req.method === "POST") {
        const raw = (await readBody(req)).toString("utf8");
        const b = (raw ? JSON.parse(raw) : {}) as { app?: string; target?: string; sub?: string | null; scope?: string; azp?: string; via?: "graft" | "direct"; claims?: Record<string, unknown> };
        const app = b.app ?? b.target ?? b.azp;
        if (!app) return json(res, 400, { error: { code: "E_BAD_REQUEST", message: "app (the target app id) is required" } });
        const sub = b.sub === null ? undefined : (b.sub ?? o.user);
        const t = await o.tokens.exchange({ app, scope: b.scope ?? o.scope, ...(sub ? { userId: sub } : {}), ...(b.azp ? { azp: b.azp } : {}), via: b.via ?? (b.azp ? "graft" : "direct"), ...(b.claims ? { claims: b.claims } : {}) });
        if (o.log) console.error("token " + (sub ?? "(anonymous)") + " → " + app + (b.azp ? " via " + b.azp : ""));
        return json(res, 200, t);
      }
      const m = /^\/apps\/([^/]+)(\/.*)?$/.exec(u.pathname);
      if (m) {
        const appId = decodeURIComponent(m[1]!);
        const user = req.headers["x-dev-user"];
        const sub = user === "" ? undefined : typeof user === "string" ? user : o.user;
        const t = await o.tokens.exchange({ app: appId, scope: o.scope, ...(sub ? { userId: sub } : {}), via: "direct" });
        const headers = new Headers();
        // Not accept-encoding: fetch decodes only what it asks for itself, and the response goes on without its
        // content-encoding, so an encoding the client offered (zstd) would arrive still compressed.
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && !["host", "connection", "authorization", "x-dev-user", "content-length", "accept-encoding"].includes(k)) headers.set(k, v);
        headers.set("authorization", "Bearer " + t.access_token);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await readBody(req));
        const r = await fetch(appUrl(o.gateway, o.tenant, appId, (m[2] ?? "/") + u.search), { method: req.method!, headers, ...(body ? { body } : {}) });
        const out: Record<string, string> = {};
        r.headers.forEach((v, k) => {
          if (k !== "content-encoding" && k !== "content-length" && k !== "transfer-encoding") out[k] = v;
        });
        res.writeHead(r.status, out);
        if (r.body) for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) res.write(c);
        return res.end();
      }
      json(res, 404, { error: { code: "E_NOT_FOUND", message: "GET /, POST /token, or /apps/<appId>/<path>" } });
    } catch (e) {
      if (e instanceof RootstockApiError) json(res, e.httpStatus || 502, e.toBody(e.requestId));
      else json(res, 502, { error: { code: "E_INTERNAL", message: (e as Error).message } });
    }
  });
  return new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(o.port, "127.0.0.1", () => ok({ url: "http://localhost:" + (server.address() as AddressInfo).port, close: () => server.close() }));
  });
}

export async function runServer(cmd: "serve" | "dev", argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      port: { type: "string", default: "8787" },
      host: { type: "string", default: "127.0.0.1" },
      data: { type: "string" },
      url: { type: "string" },
      entry: { type: "string" },
      tenant: { type: "string", default: "dev" },
      "host-port": { type: "string", default: "8788" },
      user: { type: "string", default: "dev-user" },
      scope: { type: "string", default: "*" },
      "watchdog-interval": { type: "string", default: "5" },
      "watchdog-timeout": { type: "string", default: "5" },
      "watchdog-failures": { type: "string", default: "3" },
      "no-watchdog": { type: "boolean", default: false },
      reset: { type: "boolean", default: false },
      "app-origin": { type: "string" },
      "retention-days": { type: "string" },
      "backup-dir": { type: "string" },
      "backup-every": { type: "string", default: "24" },
      "backup-keep": { type: "string", default: "7" },
      workers: { type: "string" },
      "single-process": { type: "boolean", default: false },
      split: { type: "boolean", default: false },
    },
  });
  const origins = v["app-origin"] ?? process.env.ROOTSTOCK_APP_ORIGIN;
  if (origins) {
    try {
      parseAppOriginTemplate(origins);
    } catch (e) {
      throw new CliError((e as Error).message, [], 'For example --app-origin "http://{key}.localhost:' + v.port + '"');
    }
  }
  const retentionDays = v["retention-days"] ?? process.env.ROOTSTOCK_RETENTION_DAYS;
  if (retentionDays !== undefined && !(Number(retentionDays) >= 0)) throw new CliError("--retention-days must be a number of days, 0 to keep data until it is deleted", []);
  const seconds = (name: string, value: string | undefined) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) throw new CliError("--" + name + " must be a positive number", []);
    return n;
  };
  const watchdog: Partial<WatchdogOptions> | false = v["no-watchdog"]
    ? false
    : {
        intervalMs: seconds("watchdog-interval", v["watchdog-interval"]) * 1000,
        timeoutMs: seconds("watchdog-timeout", v["watchdog-timeout"]) * 1000,
        failures: Math.ceil(seconds("watchdog-failures", v["watchdog-failures"])),
      };
  const port = Number(v.port);
  const dir = resolve(positionals[0] ?? ".");
  const dataDir = resolve(v.data ?? (cmd === "dev" ? join(dir, ".rootstock", "dev") : ".rootstock/data"));
  const url = v.url ?? process.env.ROOTSTOCK_URL ?? "http://localhost:" + port;
  // serve splits the platform into processes unless told not to; dev runs one unless told to split.
  if (v["single-process"] && (v.split || v.workers !== undefined)) throw new CliError("--single-process cannot be combined with --split or --workers", []);
  const workers = v.workers === undefined ? 1 : Number(v.workers);
  if (!Number.isInteger(workers) || workers < 1) throw new CliError("--workers must be a positive integer", []);
  const split = cmd === "serve" ? !v["single-process"] : v.split || workers > 1;
  const topology = { split, workers };
  const backups = v["backup-dir"]
    ? scheduleBackups({
        dataDir,
        dir: resolve(v["backup-dir"]),
        everyMs: seconds("backup-every", v["backup-every"]) * 3_600_000,
        keep: Math.ceil(seconds("backup-keep", v["backup-keep"])),
      })
    : undefined;
  if (cmd === "serve") {
    const adminKeys = process.env.ROOTSTOCK_ADMIN_KEYS;
    const run = await superviseWorkerd({ port, host: v.host!, dataDir, url, watchdog, ...topology, ...(adminKeys ? { adminKeys } : {}), ...(origins ? { appOrigin: origins } : {}), ...(retentionDays !== undefined ? { retentionDays } : {}) });
    const ports = workers > 1 ? "  workers on ports " + port + "–" + (port + workers - 1) : "";
    console.error("rootstock: " + url + "  data " + (relative(process.cwd(), dataDir) || ".") + (split ? ports : "  (one process)") + (origins ? "  app origins " + origins : "") + (watchdog ? "" : "  (no watchdog)") + (backups ? "  backups " + v["backup-dir"] : ""));
    // Generated on the first run when not given: say where, since registering a tenant needs it.
    if (!process.env.ROOTSTOCK_OPERATOR_KEY) console.error("  operator key (registers tenants): " + relative(process.cwd(), join(dataDir, "operator-key")));
    const stop = () => {
      backups?.stop();
      void run.stop();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return run.done;
  }

  const tenant = v.tenant!;
  const hostPort = Number(v["host-port"]);
  const issuer = "http://localhost:" + hostPort;
  if (v.reset) {
    const server = await importOptional<ServerWorkerd>("@graftweb/rootstock-server/workerd", "rootstock dev");
    for (const d of server.workerdDirectories({ dataDir })) await rm(d, { recursive: true, force: true });
    console.error("rootstock dev: deleted the local data in " + (relative(process.cwd(), dataDir) || "."));
  }
  await mkdir(dataDir, { recursive: true });
  const adminKey = await persisted(join(dataDir, "admin-key"), () => "dev_" + randomBytes(24).toString("base64url"));
  // The app's log lines, readable; the id of the app in dir is left out.
  let appId: string | undefined;
  const onLine = (line: string) => console.log(formatLogLine(line, appId));
  const run = await superviseWorkerd({ port, host: v.host!, dataDir, url, watchdog, ...topology, adminKeys: tenant + ":" + adminKey, onLine, ...(origins ? { appOrigin: origins } : {}), ...(retentionDays !== undefined ? { retentionDays } : {}) });
  const stop = () => {
    backups?.stop();
    void run.stop().then(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const keyFile = join(dataDir, "host-key.json");
  let privateJwk: JsonWebKey & { kid?: string }, publicJwk: SigningPublicJwk;
  if (existsSync(keyFile)) ({ privateJwk, publicJwk } = JSON.parse(await readFile(keyFile, "utf8")));
  else {
    ({ privateJwk, publicJwk } = await generateSigningKey("EdDSA"));
    await writeFile(keyFile, JSON.stringify({ privateJwk, publicJwk }), { mode: 0o600 });
  }
  await admin("register tenant " + tenant, url, createOperatorClient({ url, operatorKey: run.operatorKey }).putTenant(tenant, { issuer, jwks: { keys: [publicJwk] } }));
  const key = await importSigningKey(privateJwk, { kid: publicJwk.kid });
  const tokens = createTokenClient({ url, issuer, key });
  const client = await adminClient({ url, key: adminKey, tenant });
  // Development accepts every kind of client, anonymous ones too.
  await admin("policy", url, client.putPolicy({ allowAnonymousClients: true, allowDirectClients: true, allowClientsWithoutApp: true }));
  const local = await startLocalHost({ port: hostPort, gateway: url, tenant, issuer, tokens, user: v.user!, scope: v.scope!, log: true });

  const deployOnce = async () => {
    const started = Date.now();
    try {
      const { manifest } = await readManifest(dir);
      appId = manifest.id;
      if (existsSync(join(dir, TYPES_FILE)) && (await writeTypes({ dir })).changed) console.error("updated " + TYPES_FILE);
      for (const [name, value] of Object.entries(await devSecrets(dir))) await admin("secret " + name, url, client.putSecret(manifest.id, name, value));
      const r = await deploy({ url, key: adminKey, tenant, source: dir, ...(v.entry ? { entry: v.entry } : {}) });
      await grantAll(client, url, manifest.id, Object.keys(manifest.resources ?? {}));
      tokens.clear();
      console.error("deployed " + manifest.id + "@" + manifest.version + " " + r.digest.slice(0, 12) + " in " + (Date.now() - started) + " ms");
      console.error("  " + local.url + "/apps/" + manifest.id + "/   (as " + v.user + ")");
      if (origins) console.error("  " + (await appOrigin(origins, tenant, manifest.id)) + "/   (the app's origin: public paths, or a token)");
    } catch (e) {
      if (e instanceof CliError) {
        console.error((e.issues.length ? formatIssues(e.issues) + "\n" : "") + "error: " + e.message + (e.hint ? "\n  hint: " + e.hint : ""));
        if (e.code === "E_MIGRATION_CHANGED") {
          console.error("  The local database applied the migration before it was edited. Add a new migration instead, or restart with\n  rootstock dev --reset to delete the local data and apply every migration from scratch.");
        }
        if (e.code === "E_SECRET_MISSING") {
          console.error("  In development, secrets come from " + (relative(process.cwd(), join(dir, ".dev.vars")) || ".dev.vars") + " (NAME=value, one per line); rootstock dev deploys again when it changes.");
        }
      } else console.error(e);
    }
  };
  console.error("rootstock dev: gateway " + url + "/" + tenant + "  local host " + local.url);
  console.error("  admin commands: ROOTSTOCK_URL=" + url + " ROOTSTOCK_TENANT=" + tenant + " ROOTSTOCK_ADMIN_KEY=$(cat " + (relative(process.cwd(), join(dataDir, "admin-key")) || "admin-key") + ")");
  await deployOnce();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const ignored = /(^|[/\\])(\.rootstock|node_modules|\.git)([/\\]|$)/;
  watch(dir, { recursive: true }, (_event, file) => {
    if (file && (ignored.test(String(file)) || String(file) === TYPES_FILE)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      running = running.then(deployOnce);
    }, 150);
  });
  return run.done;
}
