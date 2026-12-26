/*
 * The upgrade drill: data written by a released version, then the current build on the same data.
 *
 *   npm run build && npm run upgrade -w packages/conformance
 *
 * It installs the released packages from npm (UPGRADE_FROM, default 0.1.0) into a cache directory, runs that
 * version's rootstock serve on a fresh data directory, and seeds a tenant and two apps through that version's own
 * host client and CLI: SQL rows, KV keys (UPGRADE_KEYS, default 1200, and a value over the chunk size), blobs,
 * a shared KV namespace read by the second app, a queue with delivered messages, dead letters and a backlog,
 * a secret and a cron schedule. It keeps an access token and a static admin key from before.
 *
 * Then it stops the old server and starts this repository's rootstock serve on the same data directory: first
 * killed (SIGKILL) while the first requests run the storage migrations, then started again, and it checks that
 * everything reads back the same, that the backlog and dead letters still work, that new writes and a new
 * deployment with a migration work, that the old token and admin key behave as documented, and that a further
 * restart changes nothing. UPGRADE_SLOW=1 also waits for a cron tick after the upgrade.
 *
 * It prints a Markdown report and exits 1 when a check failed; --json <file> also writes the results. The data
 * directory and the servers' logs are kept on failure (UPGRADE_KEEP=1 keeps them always).
 *
 * Against a deployment that something else upgrades in between (Cloudflare: .github/workflows/upgrade-drill.yml),
 * the same seed and checks run as two phases, without the kills:
 *
 *   UPGRADE_URL=… UPGRADE_OPERATOR_KEY=… [UPGRADE_TENANT=… UPGRADE_ADMIN_KEY=…] run.ts --phase seed --state s.json
 *   (deploy this checkout)
 *   UPGRADE_URL=… run.ts --phase verify --state s.json
 *
 * The state file holds the tenant's private key: keep it out of logs and artifacts.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, openSync, readdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appUrl } from "@graftweb/rootstock-protocol";
import { createAdminClient, createTokenClient, importSigningKey } from "@graftweb/rootstock-host";
import { build } from "../../cli/src/build.js";

const FROM = process.env.UPGRADE_FROM ?? "0.1.0";
const KEYS = Number(process.env.UPGRADE_KEYS ?? 1200);
const SLOW = Boolean(process.env.UPGRADE_SLOW);
const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "..", "..", "..");
const MAIN = "drill.main";
const PEER = "drill.peer";
const SQL_ROWS = 500;
const BLOBS = 24;

// ---- report ----

interface Check {
  phase: string;
  name: string;
  ok: boolean;
  detail?: string;
}
const checks: Check[] = [];
let phase = "setup";

function check(name: string, ok: boolean, detail?: string): boolean {
  checks.push({ phase, name, ok, ...(detail !== undefined ? { detail } : {}) });
  console.error((ok ? "  ok    " : "  FAIL  ") + phase + ": " + name + (detail && !ok ? " — " + detail : ""));
  return ok;
}

function same(name: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) return check(name, true);
  return check(name, false, "expected " + e.slice(0, 300) + ", got " + a.slice(0, 300));
}

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn().catch((e: unknown) => e as T);
    if (ok(v) || Date.now() > until) return v;
    await sleep(500);
  }
}

// ---- servers ----

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (typeof a === "object" && a ? resolve(a.port) : reject(new Error("no port"))));
    });
  });
}

interface Server {
  child: ChildProcess;
  exited: Promise<void>;
}

/** Every server started, to kill when the drill ends early. */
const running = new Set<Server>();

/** rootstock serve of a CLI (bin.js), in its own process group so that a kill reaches workerd too. */
async function serve(bin: string, dataDir: string, port: number, env: Record<string, string>, log: string): Promise<Server> {
  const url = "http://127.0.0.1:" + port;
  const out = openSync(log, "a");
  const child = spawn(process.execPath, [bin, "serve", "--data", dataDir, "--port", String(port), "--url", url, "--no-watchdog"], {
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, ...env },
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  running.add({ child, exited });
  const until = Date.now() + 60_000;
  for (;;) {
    const up = await fetch(url + "/").then(
      async (r) => ((await r.json().catch(() => null)) as { rootstock?: number } | null)?.rootstock === 1,
      () => false,
    );
    if (up) return { child, exited };
    if (child.exitCode !== null || Date.now() > until) {
      kill({ child, exited }, "SIGKILL");
      throw new Error("rootstock serve did not start; see " + log);
    }
    await sleep(200);
  }
}

function kill(s: Server, signal: NodeJS.Signals): void {
  try {
    process.kill(-s.child.pid!, signal);
  } catch {}
}

async function stop(s: Server, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  kill(s, signal);
  const done = await Promise.race([s.exited.then(() => true), sleep(15_000).then(() => false)]);
  if (!done) {
    kill(s, "SIGKILL");
    await s.exited;
  }
  // workerd may outlive the CLI by a moment: wait until the port is free.
  await sleep(500);
}

/**
 * Rows still in the layout from before (workerd only, read from the stopped server's SQLite files): KV and blob
 * rows in a namespace's base object, and queue messages and dead letters in the app's state object. Undefined
 * without node:sqlite.
 */
async function oldLayoutRows(dataDir: string): Promise<{ kv: number; queue: number } | undefined> {
  let sqlite: typeof import("node:sqlite");
  try {
    // Through require: Vite's module runner does not know node:sqlite yet.
    sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  } catch {
    return undefined;
  }
  type Db = InstanceType<typeof sqlite.DatabaseSync>;
  const one = (db: Db, sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const count = (dir: string, rows: (db: Db, tables: Set<string>) => number) => {
    let n = 0;
    if (!existsSync(dir)) return 0;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")) {
      const db = new sqlite.DatabaseSync(join(dir, f), { readOnly: true });
      try {
        n += rows(db, new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name)));
      } finally {
        db.close();
      }
    }
    return n;
  };
  return {
    // A base has the namespace's name in its config (this checkout); before the split, every object is one.
    kv: count(join(dataDir, "do", "rootstock-kv"), (db, t) => {
      if (!t.has("kv") || !t.has("blobs")) return 0;
      if (t.has("config") && one(db, "SELECT count(*) AS n FROM config WHERE key = 'name'") === 0) return 0;
      return one(db, "SELECT (SELECT count(*) FROM kv) + (SELECT count(*) FROM blobs) AS n");
    }),
    queue: count(join(dataDir, "do", "rootstock-appstate"), (db, t) => (t.has("messages") && t.has("dead") ? one(db, "SELECT (SELECT count(*) FROM messages) + (SELECT count(*) FROM dead) AS n") : 0)),
  };
}

/** The released packages, installed once per version into a cache directory. */
async function installRelease(version: string): Promise<string> {
  const dir = process.env.UPGRADE_OLD_DIR ?? join(tmpdir(), "rootstock-upgrade-" + version);
  const marker = join(dir, "node_modules", "@graftweb", "rootstock-cli", "package.json");
  if (existsSync(marker)) return dir;
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ private: true, type: "module" }));
  const workerd = JSON.parse(await readFile(join(repo, "node_modules", "workerd", "package.json"), "utf8")).version as string;
  const pkgs = ["rootstock-cli", "rootstock-server", "rootstock-host", "rootstock-protocol"].map((p) => "@graftweb/" + p + "@" + version);
  await new Promise<void>((resolve, reject) => {
    const npm = spawn(process.platform === "win32" ? "npm.cmd" : "npm", ["install", "--no-audit", "--no-fund", ...pkgs, "workerd@" + workerd], { cwd: dir, stdio: "inherit" });
    npm.once("exit", (code) => (code === 0 ? resolve() : reject(new Error("npm install of " + version + " failed"))));
  });
  return dir;
}

// ---- the apps ----

/** The admin calls the drill makes, with either version's client behind them (fromRelease, fromCurrent). */
type AnyAdmin = {
  putPackage(appId: string, digest: string, zip: BodyInit): Promise<void>;
  deploy(appId: string, r: { digest: string }): Promise<{ id: string; status: string; error?: { code: string; message: string } }>;
  deployments(appId: string): Promise<unknown>;
  authRequests(appId: string): Promise<{ requested: { app: unknown[]; delegate: unknown[]; offline: boolean; egress: string[]; public: string[] }; manifestHash: string }>;
  getGrant(appId: string): Promise<{ revision: number } | undefined>;
  putGrant(appId: string, grant: { app: unknown[]; delegate: unknown[]; offline: boolean; basedOnManifest: string; note: string }, options?: { ifMatch?: number }): Promise<unknown>;
  resources(appId: string): Promise<{ binding: string; access?: string }[]>;
  putResources(appId: string, decisions: unknown[]): Promise<unknown>;
  putSecret(appId: string, name: string, value: string): Promise<unknown>;
  secrets(appId: string): Promise<{ name: string }[]>;
  queues(appId: string): Promise<{ binding: string; backlog: number; deadLetter: number }[]>;
  deadLetters(appId: string, binding: string): Promise<{ items: { id: string }[] }>;
  replayDeadLetters(appId: string, binding: string): Promise<{ replayed: number }>;
  schedules(appId: string): Promise<{ name: string; cron: string }[]>;
  usage(appId: string): Promise<{ resources: Record<string, { bytes?: number; objects?: number }> }>;
  export(appId: string): Promise<Response>;
};

type Client = Record<string, (...args: never[]) => Promise<unknown>>;
const itemsOf = async <T>(p: Promise<unknown>) => ((await p) as { items: T[] }).items;

/** A released client: 0.1.0 names, and grants with appPermissions and delegable. */
function fromRelease(old: Client): AnyAdmin {
  const admin = old as unknown as AnyAdmin;
  return {
    ...admin,
    putGrant: (appId, { app, delegate, ...rest }, options) => admin.putGrant.call(old, appId, { appPermissions: app, delegable: delegate, ...rest } as never, options),
  };
}

/** This repository's client: verbs first, and lists as pages. */
function fromCurrent(c: ReturnType<typeof createAdminClient>): AnyAdmin {
  return {
    putPackage: c.putPackage,
    deploy: c.deploy,
    deployments: c.listDeployments,
    authRequests: c.getAuthRequests,
    getGrant: c.getGrant,
    putGrant: (appId, grant, options) => c.putGrant(appId, grant as Parameters<typeof c.putGrant>[1], options),
    resources: (appId) => itemsOf(c.listResources(appId)),
    putResources: (appId, decisions) => c.putResources(appId, decisions as Parameters<typeof c.putResources>[1]),
    putSecret: c.putSecret,
    secrets: (appId) => itemsOf(c.listSecrets(appId)),
    queues: (appId) => itemsOf(c.listQueues(appId)),
    deadLetters: (appId, binding) => c.listDeadLetters(appId, binding),
    replayDeadLetters: (appId, binding) => c.replayDeadLetters(appId, binding),
    schedules: (appId) => itemsOf(c.listSchedules(appId)),
    usage: c.getUsage,
    export: c.export,
  };
}

/** Deployments as any version returns them (a list, { active, deployments }, or { items, active }). */
function deploymentList(r: unknown): { id: string; status: string; error?: { code: string; message: string } }[] {
  const h = r as { items?: unknown[]; deployments?: unknown[] };
  return (Array.isArray(r) ? r : (h.items ?? h.deployments)) as { id: string; status: string }[];
}

async function deploy(admin: AnyAdmin, appId: string, pkg: { digest: string; zip: Uint8Array }): Promise<string> {
  await admin.putPackage(appId, pkg.digest, pkg.zip as Uint8Array<ArrayBuffer>);
  let d = await admin.deploy(appId, { digest: pkg.digest });
  const until = Date.now() + 60_000;
  while (d.status !== "active" && d.status !== "failed" && Date.now() < until) {
    await sleep(250);
    d = deploymentList(await admin.deployments(appId)).find((x) => x.id === d.id) ?? d;
  }
  if (d.status !== "active") throw new Error("deployment of " + appId + " is " + d.status + ": " + (d.error?.code ?? "") + " " + (d.error?.message ?? ""));
  return d.id;
}

async function grantAll(admin: AnyAdmin, appId: string): Promise<void> {
  const ar = await admin.authRequests(appId);
  const grant = await admin.getGrant(appId).catch(() => undefined);
  await admin.putGrant(
    appId,
    { app: ar.requested.app, delegate: ar.requested.delegate, offline: ar.requested.offline, basedOnManifest: ar.manifestHash, note: "upgrade drill" },
    grant ? { ifMatch: grant.revision } : {},
  );
  const states = await admin.resources(appId);
  await admin.putResources(appId, states.map((s) => ({ binding: s.binding, granted: true, ...(s.access ? { access: s.access } : {}) })));
}

// Deterministic contents, so that the checks after the upgrade compare against what was written.
const blobBytes = (i: number) => {
  const size = i === 0 ? 0 : Math.floor(((i * 7919) % 97) * 1024 * (i % 5 === 0 ? 20 : 1));
  const b = new Uint8Array(size);
  for (let j = 0; j < size; j++) b[j] = (i * 31 + j * 17) & 0xff;
  return b;
};
const blobKey = (i: number) => "files/" + String(i).padStart(3, "0") + ".bin";
const BIG = "big:" + "0123456789abcdef".repeat(20_000);

interface Snapshot {
  sql: unknown;
  kvKeys: string[];
  kvValues: string;
  big: unknown;
  shared: unknown[];
  blobs: string[];
  blobHashes: string[];
  secret: string;
  schedules: unknown;
  deadIds: string[];
  usage: Record<string, number | undefined>;
  activeDeployment: string;
}

/** What the seed phase hands to the verify phase (a file between the two in a remote run). */
interface State {
  from: string;
  url: string;
  tenantId: string;
  issuer: string;
  privateJwk: JsonWebKey & { kid: string; alg: string };
  staticKey?: string;
  secret: string;
  lateDue: number;
  oldToken: string;
  expected: Snapshot;
}

type Tokens = { exchange(r: { app: string; userId?: string }): Promise<{ access_token: string }> };

/** Calls to the drill's main app as a user, with a token refreshed every minute. */
function appCalls(url: string, tenantId: string, tokens: () => Tokens) {
  let cached: { token: string; at: number } | undefined;
  const call = async (path: string, init: RequestInit & { token?: string } = {}) => {
    let token = init.token;
    if (!token) {
      if (!cached || Date.now() - cached.at > 60_000) cached = { token: (await tokens().exchange({ app: MAIN, userId: "alice" })).access_token, at: Date.now() };
      token = cached.token;
    }
    const { token: _t, ...rest } = init;
    return fetch(appUrl(url, tenantId, MAIN, path), { ...rest, headers: { authorization: "Bearer " + token, ...(rest.headers as Record<string, string> | undefined) } });
  };
  const get = async <T>(path: string): Promise<T> => {
    const r = await call(path);
    const text = await r.text();
    if (!r.ok) throw new Error(path + ": " + r.status + " " + text.slice(0, 300));
    return JSON.parse(text) as T;
  };
  const send = async (path: string, method: string, body?: BodyInit) => {
    const r = await call(path, { method, ...(body !== undefined ? { body } : {}) });
    if (!r.ok) throw new Error(method + " " + path + ": " + r.status + " " + (await r.text()).slice(0, 300));
  };
  return { call, get, send, reset: () => (cached = undefined) };
}
type Calls = ReturnType<typeof appCalls>;

async function snapshot(admin: AnyAdmin, app: Calls): Promise<Snapshot> {
  const pages = async (path: string) => {
    const out: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { keys: string[]; complete: boolean; cursor: string | null } = await app.get(path + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
      out.push(...page.keys);
      cursor = page.complete ? null : page.cursor;
    } while (cursor);
    return out;
  };
  const values: unknown[] = [];
  for (let at = 0; at < KEYS; at += 50) values.push(...(await app.get<unknown[]>("/kv/range?from=" + at + "&n=" + Math.min(50, KEYS - at))));
  const blobHashes: string[] = [];
  for (let i = 0; i < BLOBS; i++) blobHashes.push((await app.get<{ sha256: string }>("/blob/" + blobKey(i))).sha256);
  const shared: unknown[] = [];
  for (let i = 0; i < 40; i += 13) shared.push((await app.get<{ value: unknown }>("/shared/s" + i)).value, (await app.get<{ body: unknown }>("/peer?key=s" + i)).body);
  const usage = await admin.usage(MAIN);
  const dead = (await admin.deadLetters(MAIN, "JOBS")) as unknown;
  return {
    sql: await app.get("/sql"),
    kvKeys: await pages("/kv"),
    kvValues: sha(JSON.stringify(values)),
    big: (await app.get<{ value: string }>("/kv/big")).value === BIG,
    shared,
    blobs: await pages("/blobs"),
    blobHashes,
    secret: (await app.get<{ sha256: string }>("/secret")).sha256,
    schedules: (await admin.schedules(MAIN)).map((s) => [s.name, s.cron]),
    // { items, cursor }; the 0.1.0 client's type said a list, but the gateway answered with a page then too.
    deadIds: (Array.isArray(dead) ? dead : (dead as { items: { id: string }[] }).items).map((d: { id: string }) => d.id).sort(),
    usage: Object.fromEntries(Object.entries(usage.resources).map(([k, v]) => [k, v.bytes])),
    activeDeployment: deploymentList(await admin.deployments(MAIN)).find((d) => d.status === "active")?.id ?? "",
  };
}

/** The release's own host client and CLI. */
async function release(version: string) {
  const dir = await installRelease(version);
  const mod = (p: string) => import(pathToFileURL(join(dir, "node_modules", "@graftweb", p)).href);
  return { host: await mod("rootstock-host/dist/index.js"), cli: await mod("rootstock-cli/dist/index.js"), bin: join(dir, "node_modules", "@graftweb", "rootstock-cli", "dist", "bin.js") };
}

const fixture = (name: string) => join(here, "fixtures", name);

/** Seed a tenant and the two apps through the release's client and CLI; returns what verify compares with. */
async function seed(o: { url: string; operatorKey: string; tenantId: string; staticKey?: string; lateSeconds: number }): Promise<State> {
  phase = FROM;
  const old = await release(FROM);
  const { url, tenantId } = o;
  const issuer = "https://upgrade.invalid/" + tenantId;
  const { key, publicJwk, privateJwk } = await old.host.generateSigningKey("EdDSA");
  await old.host.createOperatorClient({ url, operatorKey: o.operatorKey }).putTenant(tenantId, { issuer, jwks: { keys: [publicJwk] } });
  const admin = fromRelease(old.host.createAdminClient({ url, tenantId, key }) as Client);
  const tokens = old.host.createTokenClient({ url, issuer, key }) as Tokens;
  const build = async (name: string) => (await old.cli.build({ dir: fixture(name), write: false, sourcemap: false })) as { digest: string; zip: Uint8Array };
  await deploy(admin, PEER, await build("peer"));
  await grantAll(admin, PEER);
  const secret = randomBytes(16).toString("hex");
  await admin.putSecret(MAIN, "API_KEY", secret);
  await deploy(admin, MAIN, await build("main"));
  await grantAll(admin, MAIN);
  const app = appCalls(url, tenantId, () => tokens);

  for (let at = 0; at < SQL_ROWS; at += 100) await app.send("/sql/seed?from=" + at + "&n=100", "POST");
  for (let at = 0; at < KEYS; at += 40) await app.send("/kv/seed?from=" + at + "&n=" + Math.min(40, KEYS - at), "POST");
  await app.send("/kv/big", "PUT", BIG);
  for (let i = 0; i < 40; i++) await app.send("/shared/s" + i, "PUT", "shared value " + i);
  for (let i = 0; i < BLOBS; i++) await app.send("/blob/" + blobKey(i), "PUT", blobBytes(i));
  const queue = (body: unknown, delaySeconds?: number) => app.send("/queue", "POST", JSON.stringify({ body, ...(delaySeconds ? { delaySeconds } : {}) }));
  for (let n = 0; n < 5; n++) await queue({ kind: "ok", n });
  for (let n = 0; n < 3; n++) await queue({ kind: "fail", n });
  const lateDue = Date.now() + o.lateSeconds * 1000;
  for (let n = 0; n < 4; n++) await queue({ kind: "late", n }, o.lateSeconds);
  for (let n = 0; n < 2; n++) await queue({ kind: "far", n }, 3600);
  const q = await eventually(() => admin.queues(MAIN), (q) => q[0]?.deadLetter === 3, 60_000);
  check("3 messages failed for good into dead letters", q[0]?.deadLetter === 3, JSON.stringify(q));
  const ok = await eventually(() => app.get<{ kind: string }[]>("/received"), (r) => r.filter((x) => x.kind === "ok").length === 5, 30_000);
  check("5 messages delivered", Array.isArray(ok) && ok.filter((x) => x.kind === "ok").length === 5);
  check("6 messages waiting (delayed)", q[0]?.backlog === 6, JSON.stringify(q));

  const expected = await snapshot(admin, app);
  same("every KV key", expected.kvKeys.filter((k) => k.startsWith("k/")).length, KEYS);
  same("blob contents as written", expected.blobHashes, Array.from({ length: BLOBS }, (_, i) => sha(blobBytes(i))));
  same("the worker reads the secret", expected.secret, sha(secret));
  same("the second app reads the shared namespace", expected.shared.filter((_, i) => i % 2 === 1), [0, 13, 26, 39].map((i) => ({ value: "shared value " + i })));
  if (o.staticKey) {
    same("a static admin key opens the admin API", (await fetch(url + "/v1/apps/" + MAIN + "/grant", { headers: { authorization: "Bearer " + o.staticKey } })).status, 200);
    const onApp = await fetch(appUrl(url, tenantId, MAIN, "/hello"), { headers: { authorization: "Bearer " + o.staticKey } });
    check("a static admin key on an app path: " + onApp.status, true);
  }
  const oldToken = (await tokens.exchange({ app: MAIN, userId: "alice" })).access_token;
  return { from: FROM, url, tenantId, issuer, privateJwk, ...(o.staticKey ? { staticKey: o.staticKey } : {}), secret, lateDue, oldToken, expected };
}

async function clientsOf(s: State) {
  const key = await importSigningKey(s.privateJwk);
  const admin = fromCurrent(createAdminClient({ url: s.url, tenantId: s.tenantId, key }));
  const tokens = createTokenClient({ url: s.url, issuer: s.issuer, key }) as unknown as Tokens;
  return { admin, app: appCalls(s.url, s.tenantId, () => tokens) };
}

/** Everything reads back as it was written. */
async function verifyData(s: State, admin: AnyAdmin, app: Calls, label = ""): Promise<Snapshot> {
  const e = s.expected;
  const after = await snapshot(admin, app);
  same(label + "SQL rows", (after.sql as { id: number }[]).filter((r) => r.id < SQL_ROWS), e.sql);
  same(label + "KV keys", after.kvKeys.filter((k) => k !== "after" && k !== "drill:heal"), e.kvKeys);
  same(label + "KV values and metadata", after.kvValues, e.kvValues);
  same(label + "a chunked KV value", after.big, true);
  same(label + "shared namespace, from both apps", after.shared, e.shared);
  same(label + "blob list", after.blobs.filter((k) => !k.startsWith("after.bin")), e.blobs);
  same(label + "blob contents", after.blobHashes, e.blobHashes);
  same(label + "secret", after.secret, e.secret);
  same(label + "schedules", after.schedules, e.schedules);
  for (const [binding, bytes] of Object.entries(e.usage)) if (binding !== "JOBS" && !label) same("usage of " + binding, after.usage[binding], bytes);
  return after;
}

/** After the upgrade: the data, the queue, old credentials, new writes, a new deployment. */
async function verify(s: State, o: { slow: boolean }): Promise<void> {
  phase = "upgrade";
  const { admin, app } = await clientsOf(s);
  const after = await verifyData(s, admin, app);
  same("the active deployment", after.activeDeployment, s.expected.activeDeployment);
  same("dead letters", after.deadIds, s.expected.deadIds);
  same("an access token from before the upgrade still works", (await app.call("/hello", { token: s.oldToken })).status, 200);
  if (s.staticKey) {
    same("a static admin key still opens the admin API", (await fetch(s.url + "/v1/apps/" + MAIN + "/grant", { headers: { authorization: "Bearer " + s.staticKey } })).status, 200);
    same("a static admin key on an app path is refused (static keys open /v1 only)", (await fetch(appUrl(s.url, s.tenantId, MAIN, "/hello"), { headers: { authorization: "Bearer " + s.staticKey } })).status, 401);
  }

  const late = await eventually(() => app.get<{ kind: string; n: number }[]>("/received"), (r) => Array.isArray(r) && r.filter((x) => x.kind === "late").length >= 4, Math.max(0, s.lateDue - Date.now()) + 30_000);
  same("delayed messages from before are delivered once", Array.isArray(late) ? late.filter((x) => x.kind === "late").map((x) => x.n) : String(late), [0, 1, 2, 3]);
  same("messages delayed by an hour still wait", (await admin.queues(MAIN)).find((x) => x.binding === "JOBS")?.backlog, 2);
  await app.send("/kv/drill:heal", "PUT", "1");
  same("dead letters replay", (await admin.replayDeadLetters(MAIN, "JOBS")).replayed, 3);
  const healed = await eventually(() => app.get<{ kind: string }[]>("/received"), (r) => Array.isArray(r) && r.filter((x) => x.kind === "fail").length === 3, 30_000);
  same("replayed dead letters are delivered", Array.isArray(healed) ? healed.filter((x) => x.kind === "fail").length : String(healed), 3);
  same("no message was delivered twice", Array.isArray(healed) ? healed.filter((x) => x.kind === "ok").length : String(healed), 5);

  await app.send("/kv/after", "PUT", "written after the upgrade");
  same("a KV write after the upgrade", (await app.get<{ value: string }>("/kv/after")).value, "written after the upgrade");
  await app.send("/sql/seed?from=" + SQL_ROWS + "&n=10", "POST");
  same("an SQL write after the upgrade", (await app.get<unknown[]>("/sql")).length, SQL_ROWS + 10);
  await app.send("/blob/after.bin", "PUT", "after");
  same("a blob write after the upgrade", (await app.get<{ sha256: string }>("/blob/after.bin")).sha256, sha("after"));
  const exp = await admin.export(MAIN);
  same("export", exp.status, 200);
  await exp.body?.cancel();

  // A new version with a migration, built and deployed with this checkout.
  const next = await mkdtemp(join(tmpdir(), "rootstock-upgrade-next-"));
  await cp(fixture("main"), next, { recursive: true });
  const manifest = JSON.parse(await readFile(join(next, "rootstock.json"), "utf8"));
  await writeFile(join(next, "rootstock.json"), JSON.stringify({ ...manifest, version: "1.1.0" }, null, 2));
  await writeFile(join(next, "migrations", "0002_tag.sql"), "ALTER TABLE items ADD COLUMN tag TEXT;\n");
  const built = await build({ dir: next, write: false, sourcemap: false });
  await rm(next, { recursive: true, force: true });
  try {
    await deploy(admin, MAIN, built);
    check("a new version with a migration deploys", true);
  } catch (e) {
    check("a new version with a migration deploys", false, String((e as Error).message));
  }
  same("its data is still there", (await app.get<unknown[]>("/sql")).length, SQL_ROWS + 10);

  if (o.slow) {
    const since = Date.now();
    const ticks = await eventually(() => app.get<{ at: number }[]>("/ticks"), (t) => Array.isArray(t) && t.some((x) => x.at >= since), 130_000);
    check("the cron schedule runs after the upgrade", Array.isArray(ticks) && ticks.some((x) => x.at >= since));
  }
}

function report(jsonOut: string | undefined): Promise<number> | number {
  const failed = checks.filter((c) => !c.ok);
  console.log("## Upgrade drill: " + FROM + " → this checkout\n");
  console.log("| Phase | Check | Result |\n|---|---|---|");
  for (const c of checks) console.log("| " + c.phase + " | " + c.name + " | " + (c.ok ? "ok" : "**failed**: " + (c.detail ?? "").replace(/\|/g, "\\|")) + " |");
  console.log("\n" + (checks.length - failed.length) + " of " + checks.length + " checks passed.");
  const code = failed.length ? 1 : 0;
  return jsonOut ? writeFile(jsonOut, JSON.stringify({ from: FROM, keys: KEYS, checks }, null, 2) + "\n").then(() => code) : code;
}

/** The whole drill on workerd: the release's rootstock serve, then this checkout's on the same data directory. */
async function local(): Promise<{ work: string }> {
  const work = await mkdtemp(join(tmpdir(), "rootstock-upgrade-run-"));
  const dataDir = join(work, "data");
  const logOld = join(work, "serve-" + FROM + ".log");
  const logNew = join(work, "serve-main.log");
  const port = await freePort();
  const url = "http://127.0.0.1:" + port;
  const tenantId = "upgrade-" + randomBytes(4).toString("hex");
  const staticKey = "ak_" + randomBytes(18).toString("base64url");
  const env = { ROOTSTOCK_ADMIN_KEYS: tenantId + ":" + staticKey };
  const mainBin = join(repo, "packages", "cli", "dist", "bin.js");
  if (!existsSync(mainBin)) throw new Error("build the repository first (npm run build)");
  console.error("upgrade drill: " + FROM + " → this checkout on workerd, data in " + dataDir);

  const old = await release(FROM);
  let server = await serve(old.bin, dataDir, port, env, logOld);
  const operatorKey = (await readFile(join(dataDir, "operator-key"), "utf8")).trim();
  const state = await seed({ url, operatorKey, tenantId, staticKey, lateSeconds: 45 });
  await stop(server);
  const initial = await oldLayoutRows(dataDir);
  if (initial) check("rows in the old layout: " + initial.kv + " KV and blob rows, " + initial.queue + " queue rows", initial.kv > KEYS && initial.queue > 0);

  // The first requests after the upgrade start moving the KV and blob rows to their shards and the queues to their
  // own objects: kill the process while they run, at a few points, before the run that is checked.
  phase = "upgrade, interrupted";
  const { admin, app } = await clientsOf(state);
  const remaining: string[] = [];
  // "moving": as soon as the SQLite files show the move under way; then after fixed times.
  const killAfter = (process.env.UPGRADE_KILL_AFTER ?? "moving,600,2500").split(",");
  for (const when of killAfter) {
    server = await serve(mainBin, dataDir, port, env, logNew);
    const inflight = [app.get("/kv"), app.get("/kv/range?from=0&n=50"), admin.queues(MAIN), app.get("/blobs"), app.get("/shared/s1"), app.get("/blob/" + blobKey(1))].map((p) => p.catch(() => undefined));
    if (when === "moving" && initial) {
      const until = Date.now() + 10_000;
      for (;;) {
        const now = await oldLayoutRows(dataDir).catch(() => undefined);
        if ((now && now.kv < initial.kv) || Date.now() > until) break;
        await sleep(10);
      }
    } else await sleep(Number(when) || 0);
    await stop(server, "SIGKILL");
    await Promise.all(inflight);
    const left = await oldLayoutRows(dataDir);
    if (left) remaining.push(left.kv + "/" + left.queue);
  }
  check("killed " + killAfter.length + " times while the first requests ran (" + killAfter.join(", ") + ")" + (remaining.length ? "; KV/queue rows left in the old layout after each: " + remaining.join(", ") : ""), true);
  if (initial && !remaining.some((r) => { const kv = Number(r.split("/")[0]); return kv > 0 && kv < initial.kv; })) console.error("  note: no kill landed in the middle of the KV move; try other UPGRADE_KILL_AFTER");

  server = await serve(mainBin, dataDir, port, env, logNew);
  await verify(state, { slow: SLOW });

  // Again: nothing left to migrate, nothing changes.
  phase = "restart";
  await stop(server);
  const settled = await oldLayoutRows(dataDir);
  if (settled) same("nothing is left in the old layout", settled, { kv: 0, queue: 0 });
  server = await serve(mainBin, dataDir, port, env, logNew);
  app.reset();
  await verifyData(state, admin, app, "again: ");
  await stop(server);
  return { work };
}

async function main(): Promise<number> {
  const arg = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
  const jsonOut = arg("--json");
  const remote = process.env.UPGRADE_URL;
  if (!remote) {
    const { work } = await local();
    const code = await report(jsonOut);
    if (code || process.env.UPGRADE_KEEP) console.error("kept " + work);
    else await rm(work, { recursive: true, force: true });
    return code;
  }
  // A deployment someone else upgrades between the phases (the Cloudflare workflow).
  const stateFile = arg("--state");
  const which = arg("--phase");
  if (!stateFile || (which !== "seed" && which !== "verify")) throw new Error("with UPGRADE_URL: --phase seed|verify --state <file>");
  if (which === "seed") {
    const operatorKey = process.env.UPGRADE_OPERATOR_KEY;
    if (!operatorKey) throw new Error("--phase seed needs UPGRADE_OPERATOR_KEY");
    const state = await seed({
      url: remote.replace(/\/+$/, ""),
      operatorKey,
      tenantId: process.env.UPGRADE_TENANT ?? "upgrade-" + randomBytes(4).toString("hex"),
      ...(process.env.UPGRADE_ADMIN_KEY ? { staticKey: process.env.UPGRADE_ADMIN_KEY } : {}),
      lateSeconds: Number(process.env.UPGRADE_LATE_SECONDS ?? 240),
    });
    await writeFile(stateFile, JSON.stringify(state), { mode: 0o600 });
  } else {
    const state = JSON.parse(await readFile(stateFile, "utf8")) as State;
    await verify(state, { slow: SLOW });
  }
  return report(jsonOut);
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    for (const s of running) kill(s, "SIGKILL");
    process.exit(1);
  },
);
