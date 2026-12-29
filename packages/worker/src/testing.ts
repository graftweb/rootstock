/*
 * Unit tests for app workers in Node.js (vitest, node:test): the bindings of rootstock.json in
 * memory, env.RS with stand-ins for other apps and the host, and helpers that call the worker's
 * handlers as the platform does, with a principal of your choosing. SQL runs on node:sqlite
 * (Node.js 22.13 or later). Not for production: the platform's quotas, limits and isolation are
 * not modelled.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  batchExpectations,
  checkBudget,
  checkExpectation,
  MIGRATION_PATTERN,
  RootstockError,
  parseAppAuditEntry,
  readerBudget,
  sqlBudget,
  validateManifest,
  type AppAuditEntry,
  type BlobConditional,
  type BlobMeta,
  type BlobObject,
  type BlobStore,
  type KvStore,
  type MessageBatch,
  type Principal,
  type Queue,
  type QueueMessage,
  type RootstockManifest,
  type RootstockPlatform,
  type ScheduledEvent,
  type SqlBatchOptions,
  type SqlBudget,
  type SqlDatabase,
  type SqlResult,
  type SqlStatement,
  type SqlValue,
} from "@graftweb/rootstock-protocol";
import type { WorkerContext, WorkerEnv } from "./index.js";

/** The origin requests to the worker have in tests; the worker sees its own path on it. */
export const TEST_ORIGIN = "https://rootstock.test";

/** A stand-in for another app or the host: answers env.RS.app(id).fetch and env.RS.host().fetch in tests. */
export type StandInHandler = (request: Request, options: { userId?: string; as?: "app" }) => Response | Promise<Response>;

/** A worker as defineWorker returns it, or any object with the same handlers. */
export interface TestWorker<Env> {
  fetch?(request: Request, env: WorkerEnv<Env>, ctx: never): Response | Promise<Response>;
  scheduled?(event: ScheduledEvent, env: WorkerEnv<Env>, ctx: never): void | Promise<void>;
  queue?(batch: MessageBatch, env: WorkerEnv<Env>, ctx: never): void | Promise<void>;
}

export interface TestEnvOptions {
  /** The app's source directory: rootstock.json and its migrations are read from it. */
  dir?: string;
  /** Or the manifest itself; with migrations by SQL binding, in order. */
  manifest?: RootstockManifest;
  /**
   * SQL to run by SQL binding, in order: by default the binding's migrations. For a readFrom binding, the SQL that
   * builds the other app's database (its migrations, then rows); the binding is read-only after it.
   */
  migrations?: Record<string, string[]>;
  /** Secret values; a required secret that is missing fails like E_SECRET_MISSING. */
  secrets?: Record<string, string>;
  /** Override the manifest's vars. */
  vars?: Record<string, string>;
  tenantId?: string;
  /** Other apps' backends for env.RS.app(id).fetch(), by app id. */
  apps?: Record<string, StandInHandler>;
  /** The host backend for env.RS.host().fetch(). */
  host?: StandInHandler;
  /** The clock of KV expiry and blob upload times. Default Date.now. */
  now?: () => number;
}

export type RequestOptions = RequestInit & {
  /** Who calls: merged over a signed-in user with every scope; "anonymous" for nobody. */
  principal?: Partial<Principal> | "anonymous";
};

/** What a test queue holds: messages sent and not yet acknowledged by a delivery. */
export interface TestQueue<T = unknown> extends Queue<T> {
  readonly pending: { id: string; body: T; attempts: number; timestamp: number; delaySeconds?: number; dedupKey?: string }[];
}

export interface TestEnv<Env> {
  /** The env the worker gets: the manifest's bindings, secrets and vars, and env.RS. */
  env: WorkerEnv<Env>;
  queues: Record<string, TestQueue>;
  /** What the worker wrote with env.RS.audit, oldest first, as the platform checked it. */
  audits: AppAuditEntry[];
  /** Call the worker's fetch handler; resolves after the response and every waitUntil promise. */
  fetch(worker: TestWorker<Env>, input: string | Request, init?: RequestOptions): Promise<Response>;
  /** Run a schedule of the manifest, as the app. */
  scheduled(worker: TestWorker<Env>, name: string, event?: Partial<ScheduledEvent>): Promise<void>;
  /** Deliver a queue's pending messages, as the app; acknowledged ones leave the queue. */
  deliver(worker: TestWorker<Env>, binding: string): Promise<{ acked: string[]; retried: string[] }>;
  /** A principal with test defaults: a signed-in user with every scope. */
  principal(p?: Partial<Principal> | "anonymous"): Principal;
  /** Close the SQL databases. */
  close(): void;
}

let ids = 0;
const nextId = (prefix: string) => prefix + (++ids).toString(36);

// ---- SQL on node:sqlite ----

interface NodeStatement {
  all(...values: unknown[]): Record<string, unknown>[];
  iterate(...values: unknown[]): Iterable<Record<string, unknown>>;
  columns?(): { name: string }[];
}
interface NodeDatabase {
  prepare(sql: string): NodeStatement;
  exec(sql: string): void;
  close(): void;
}

const TRANSACTION = /^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)$/i;
const FORBIDDEN = /^(ATTACH|DETACH|VACUUM)$/i;
/** The virtual table modules the platform's SQLite accepts; it refuses others (fts3, fts4, geopoly…) as not authorized. */
const VIRTUAL_MODULES = new Set(["fts5", "rtree", "rtree_i32"]);
const VIRTUAL_TABLE = /^\s*CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*?\bUSING\s+([A-Za-z0-9_]+)/i;

/** The statements of a SQL text, without comments and string contents: each one's first keyword and text. */
function statements(sql: string): { keyword: string; text: string }[] {
  const out: { keyword: string; text: string }[] = [];
  let current = "";
  let i = 0;
  const flush = () => {
    const word = /^\s*([A-Za-z]+)/.exec(current)?.[1];
    if (current.trim()) out.push({ keyword: word ?? "", text: current });
    current = "";
  };
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
    } else if (c === "'" || c === '"' || c === "`") {
      const end = sql.indexOf(c, i + 1);
      current += "x";
      i = end < 0 ? sql.length : end + 1;
    } else if (c === ";") {
      flush();
      i++;
    } else {
      current += c;
      i++;
    }
  }
  flush();
  return out;
}

function guard(sql: string, single: boolean): void {
  const list = statements(sql);
  for (const { keyword, text } of list) {
    if (TRANSACTION.test(keyword)) throw new RootstockError("E_SQL_TX_UNSUPPORTED", keyword.toUpperCase() + " is not supported");
    if (FORBIDDEN.test(keyword)) throw new RootstockError("E_SQL", keyword.toUpperCase() + " is not allowed", { cause: "not authorized" });
    const module = VIRTUAL_TABLE.exec(text)?.[1];
    if (module !== undefined && !VIRTUAL_MODULES.has(module.toLowerCase())) throw new RootstockError("E_SQL", "not authorized: SQLITE_AUTH", { cause: "not authorized: SQLITE_AUTH" });
  }
  if (single && list.length !== 1) throw new RootstockError("E_SQL", list.length === 0 ? "no SQL statement" : "prepare() takes one statement; use batch() for several", { statements: list.length });
}

function readOnlyError(): RootstockError {
  return new RootstockError("E_FORBIDDEN", "the database is read-only for this app; the write was rolled back");
}

function toSqlError(e: unknown): RootstockError {
  if (e instanceof RootstockError) return e;
  const message = e instanceof Error ? e.message : String(e);
  return new RootstockError("E_SQL", message, { cause: message });
}

function param(v: SqlValue): unknown {
  if (v === undefined) throw new RootstockError("E_REQUEST_INVALID", "a bound value is undefined; use null");
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return v;
}

function value(v: unknown): SqlValue {
  if (v instanceof Uint8Array) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer;
  if (typeof v === "bigint") return Number(v);
  return v as SqlValue;
}

function row(r: Record<string, unknown>): Record<string, SqlValue> {
  const out: Record<string, SqlValue> = {};
  for (const [k, v] of Object.entries(r)) out[k] = value(v);
  return out;
}

/*
 * A budget counts the rows a statement returns: node:sqlite does not say how many it read. So in
 * tests a budget stops a query that returns too many rows, not one that reads many to return few.
 */
function sqlDatabase(db: NodeDatabase, budget?: SqlBudget, readOnly = false): SqlDatabase {
  const sqlError = (e: unknown) => (readOnly && /readonly|read-only/i.test(e instanceof Error ? e.message : "") ? readOnlyError() : toSqlError(e));
  const counters = db.prepare("SELECT total_changes() AS changes, last_insert_rowid() AS rowid");
  const execute = (sql: string, values: SqlValue[]) => {
    guard(sql, true);
    const started = Date.now();
    // As on the platform, a statement stopped for its budget leaves no writes behind.
    if (budget) db.exec("SAVEPOINT rootstock_budget");
    try {
      const before = Number(counters.all()[0]!.changes);
      const stmt = db.prepare(sql);
      const rows: Record<string, unknown>[] = [];
      for (const r of stmt.iterate(...values.map(param))) {
        rows.push(r as Record<string, unknown>);
        checkBudget(budget, rows.length);
      }
      if (budget) db.exec("RELEASE rootstock_budget");
      const after = counters.all()[0]!;
      const columns = stmt.columns?.().map((c) => c.name) ?? Object.keys(rows[0] ?? {});
      const changes = Number(after.changes) - before;
      return {
        rows: rows.map(row),
        columns,
        meta: { changes, lastRowId: Number(after.rowid), rowsRead: rows.length, rowsWritten: changes, durationMs: Date.now() - started },
      };
    } catch (e) {
      if (budget) db.exec("ROLLBACK TO rootstock_budget; RELEASE rootstock_budget");
      throw sqlError(e);
    }
  };
  const runners = new WeakMap<SqlStatement, () => SqlResult<unknown>>();
  const statement = (sql: string, values: SqlValue[]): SqlStatement => {
    const s: SqlStatement = {
      bind: (...v: SqlValue[]) => statement(sql, v),
      async all<T>() {
        const r = execute(sql, values);
        return { results: r.rows as T[], meta: r.meta };
      },
      async first<T>(column?: string): Promise<T | null> {
        const first = execute(sql, values).rows[0];
        if (!first) return null;
        return (column === undefined ? first : (first[column] ?? null)) as T;
      },
      async run() {
        return { results: [], meta: execute(sql, values).meta };
      },
      async raw<T>(options?: { columnNames?: boolean }): Promise<T[]> {
        const r = execute(sql, values);
        const rows = r.rows.map((x) => Object.values(x));
        return (options?.columnNames ? [r.columns, ...rows] : rows) as T[];
      },
    };
    runners.set(s, () => {
      const r = execute(sql, values);
      return { results: r.rows, meta: r.meta };
    });
    return s;
  };
  return {
    prepare: (sql) => statement(sql, []),
    async batch<T>(list: SqlStatement[], options?: SqlBatchOptions) {
      const expect = batchExpectations(options?.expect, list.length);
      db.exec("BEGIN");
      let index = 0;
      try {
        const out = list.map((s, i) => {
          index = i;
          const run = runners.get(s);
          if (!run) throw new RootstockError("E_REQUEST_INVALID", "batch() takes statements of this database");
          const r = run() as SqlResult<T>;
          checkExpectation(expect, i, { changes: r.meta.changes, rows: r.results.length });
          return r;
        });
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        // As on the platform: the error says which statement of the batch failed.
        const error = sqlError(e);
        throw new RootstockError(error.code, error.message, { ...error.detail, index });
      }
    },
    async exec(sql) {
      if (readOnly) throw new RootstockError("E_FORBIDDEN", "exec() is not available on a read-only database; use prepare() or batch()");
      guard(sql, false);
      const started = Date.now();
      try {
        db.exec(sql);
      } catch (e) {
        throw sqlError(e);
      }
      return { count: statements(sql).length, durationMs: Date.now() - started };
    },
    withBudget: (b) => sqlDatabase(db, readOnly ? readerBudget(sqlBudget(b)) : sqlBudget(b), readOnly),
  };
}

function openDatabase(): NodeDatabase {
  // getBuiltinModule rather than import: bundlers and test runners that transform modules do not all resolve node:sqlite.
  const sqlite = process.getBuiltinModule?.("node:sqlite") as { DatabaseSync: new (path: string) => NodeDatabase } | undefined;
  if (!sqlite) throw new Error("SQL bindings in tests need node:sqlite (Node.js 22.13 or later)");
  return new sqlite.DatabaseSync(":memory:");
}

// ---- KV ----

function kvStore(now: () => number): KvStore {
  const entries = new Map<string, { value: string | ArrayBuffer; metadata: unknown; expiration?: number }>();
  const live = (key: string) => {
    const e = entries.get(key);
    if (e?.expiration !== undefined && e.expiration * 1000 <= now()) {
      entries.delete(key);
      return undefined;
    }
    return e;
  };
  const read = (key: string, type = "text"): unknown => {
    const e = live(key);
    if (!e) return null;
    const text = () => (typeof e.value === "string" ? e.value : new TextDecoder().decode(e.value));
    if (type === "json") return JSON.parse(text());
    if (type === "arrayBuffer") return typeof e.value === "string" ? new TextEncoder().encode(e.value).buffer : e.value.slice(0);
    return text();
  };
  return {
    get: (async (key: string, type?: "text" | "json" | "arrayBuffer") => read(key, type)) as KvStore["get"],
    async getWithMetadata<M>(key: string) {
      const e = live(key);
      return { value: e ? (read(key) as string) : null, metadata: (e?.metadata ?? null) as M | null };
    },
    async put(key, value, options) {
      if (options?.ttlSeconds !== undefined && options.ttlSeconds < 60) throw new RootstockError("E_REQUEST_INVALID", "ttlSeconds is at least 60");
      entries.set(key, {
        value: typeof value === "string" ? value : value.slice(0),
        metadata: options?.metadata ?? null,
        ...(options?.ttlSeconds !== undefined ? { expiration: Math.floor(now() / 1000) + options.ttlSeconds } : {}),
      });
    },
    async delete(key) {
      entries.delete(key);
    },
    async list<M>(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
      const limit = Math.min(1000, options.limit ?? 1000);
      const names = [...entries.keys()].filter((k) => k.startsWith(options.prefix ?? "") && (options.cursor === undefined || k > options.cursor) && live(k)).sort();
      const page = names.slice(0, limit);
      const keys = page.map((name) => {
        const e = entries.get(name)!;
        return { name, ...(e.expiration !== undefined ? { expiration: e.expiration } : {}), ...(e.metadata !== null ? { metadata: e.metadata as M } : {}) };
      });
      const more = names.length > limit;
      return { keys, list_complete: !more, ...(more ? { cursor: page[page.length - 1]! } : {}) };
    },
  };
}

// ---- Blob ----

async function bytesOf(body: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
}

function blobStore(now: () => number): BlobStore {
  const objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; meta: BlobMeta }>();
  const met = (meta: BlobMeta | undefined, c: BlobConditional | undefined) =>
    !c || ((c.etagMatches === undefined || meta?.etag === c.etagMatches) && (c.etagDoesNotMatch === undefined || meta?.etag !== c.etagDoesNotMatch));
  return {
    async get(key, options) {
      const o = objects.get(key);
      if (!o || !met(o.meta, options?.onlyIf)) return null;
      const start = options?.range?.offset ?? 0;
      const bytes = o.bytes.slice(start, options?.range?.length === undefined ? undefined : start + options.range.length);
      const object: BlobObject = {
        ...o.meta,
        body: new Response(bytes).body!,
        arrayBuffer: async () => bytes.slice().buffer,
        text: async () => new TextDecoder().decode(bytes),
        json: async <T>() => JSON.parse(new TextDecoder().decode(bytes)) as T,
      };
      return object;
    },
    async head(key) {
      return objects.get(key)?.meta ?? null;
    },
    async put(key, body, options) {
      if (!met(objects.get(key)?.meta, options?.onlyIf)) return null;
      const bytes = await bytesOf(body);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const etag = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
      const meta: BlobMeta = {
        key,
        size: bytes.byteLength,
        etag,
        uploaded: now(),
        ...(options?.contentType ? { contentType: options.contentType } : {}),
        ...(options?.meta ? { meta: { ...options.meta } } : {}),
      };
      objects.set(key, { bytes, meta });
      return meta;
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    async list(options = {}) {
      const prefix = options.prefix ?? "";
      const limit = Math.min(1000, options.limit ?? 1000);
      const found: BlobMeta[] = [];
      const prefixes = new Set<string>();
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && (options.cursor === undefined || k > options.cursor)).sort();
      let last: string | undefined;
      let more = false;
      for (const k of keys) {
        if (found.length + prefixes.size >= limit) {
          more = true;
          break;
        }
        const cut = options.delimiter ? k.indexOf(options.delimiter, prefix.length) : -1;
        if (cut >= 0) prefixes.add(k.slice(0, cut + 1));
        else found.push(objects.get(k)!.meta);
        last = k;
      }
      return { objects: found, prefixes: [...prefixes], ...(more && last !== undefined ? { cursor: last } : {}) };
    },
  };
}

// ---- Queue ----

function testQueue(now: () => number): TestQueue {
  const pending: TestQueue["pending"] = [];
  const send = (body: unknown, options: { delaySeconds?: number; dedupKey?: string } = {}) => {
    if (options.dedupKey !== undefined && pending.some((m) => m.dedupKey === options.dedupKey)) return;
    pending.push({ id: nextId("m"), body: JSON.parse(JSON.stringify(body ?? null)), attempts: 0, timestamp: now(), ...options });
  };
  return {
    pending,
    async send(body, options) {
      send(body, options);
    },
    async sendBatch(messages) {
      for (const { body, ...options } of messages) send(body, options);
    },
  };
}

// ---- the test env ----

async function migrationsOf(dir: string, manifest: RootstockManifest): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const [binding, r] of Object.entries(manifest.resources ?? {})) {
    if (r.type !== "sql" || r.readFrom) continue;
    const path = join(dir, r.migrations ?? "migrations");
    const files = await readdir(path).catch(() => [] as string[]);
    const names = files.filter((f) => MIGRATION_PATTERN.test(f)).sort();
    out[binding] = await Promise.all(names.map((f) => readFile(join(path, f), "utf8")));
  }
  return out;
}

function fetcher(handler: StandInHandler | undefined, what: string, options: { userId?: string; as?: "app" }) {
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      if (!handler) throw new RootstockError("E_NOT_FOUND", what + " has no stand-in in this test", { hint: "pass it in createTestEnv's apps or host" });
      const request = input instanceof Request ? new Request(input, init) : new Request(new URL(String(input), TEST_ORIGIN), init);
      return handler(request, options);
    },
  };
}

/** A test env for an app: `const t = await createTestEnv<Env>({ dir: "." })`, then `await t.fetch(worker, "/notes")`. */
export async function createTestEnv<Env = Record<string, unknown>>(options: TestEnvOptions = {}): Promise<TestEnv<Env>> {
  const now = options.now ?? Date.now;
  let manifest = options.manifest;
  if (!manifest) {
    if (!options.dir) throw new TypeError("createTestEnv needs dir or manifest");
    const r = validateManifest(JSON.parse(await readFile(join(options.dir, "rootstock.json"), "utf8")));
    if (!r.ok) throw new Error("rootstock.json is invalid: " + r.issues.map((i) => i.path + " " + i.message).join("; "));
    manifest = r.manifest;
  }
  const migrations = options.migrations ?? (options.dir ? await migrationsOf(options.dir, manifest) : {});
  const tenantId = options.tenantId ?? "test";
  const env: Record<string, unknown> = { ...manifest.vars, ...options.vars };
  const queues: Record<string, TestQueue> = {};
  const audits: AppAuditEntry[] = [];
  const databases: NodeDatabase[] = [];
  for (const [binding, r] of Object.entries(manifest.resources ?? {})) {
    if (r.type === "sql") {
      const db = openDatabase();
      databases.push(db);
      for (const sql of migrations[binding] ?? []) db.exec(sql);
      // As on the platform, a reader of another app's database cannot write to it.
      if (r.readFrom) db.exec("PRAGMA query_only = ON");
      env[binding] = r.readFrom ? sqlDatabase(db, readerBudget(undefined), true) : sqlDatabase(db);
    } else if (r.type === "kv") env[binding] = kvStore(now);
    else if (r.type === "blob") env[binding] = blobStore(now);
    else env[binding] = queues[binding] = testQueue(now);
  }
  for (const s of manifest.secrets ?? []) {
    const v = options.secrets?.[s.name];
    if (v !== undefined) env[s.name] = v;
    else if (s.required) throw new RootstockError("E_SECRET_MISSING", "the required secret " + s.name + " is not set", { secret: s.name, hint: "pass it in createTestEnv's secrets" });
  }
  const scope = (userId?: string) => ({
    app: (appId: string, o?: { as?: "app" }) => fetcher(options.apps?.[appId], "app " + appId, { ...(userId !== undefined ? { userId } : {}), ...(o?.as ? { as: o.as } : {}) }),
    host: (o?: { as?: "app" }) => fetcher(options.host, "the host", { ...(userId !== undefined ? { userId } : {}), ...(o?.as ? { as: o.as } : {}) }),
  });
  const rs: RootstockPlatform = {
    tenantId,
    appId: manifest.id,
    deployment: { id: "test-deployment", digest: "0".repeat(64), version: manifest.version },
    resources: Object.fromEntries(Object.keys(manifest.resources ?? {}).map((b) => [b, { granted: true }])),
    ...scope(),
    asUser: (userId) => scope(userId),
    audit: async (entry) => void audits.push(parseAppAuditEntry(entry)),
  };
  env.RS = rs;

  const principal = (p: Partial<Principal> | "anonymous" = {}): Principal =>
    p === "anonymous"
      ? { tenantId, kind: "anonymous", scopes: [], target: manifest.id, requestId: nextId("r") }
      : { tenantId, kind: "user-delegated", userId: "test-user", scopes: ["*"], target: manifest.id, requestId: nextId("r"), ...p };
  const asApp = (): Principal => ({ tenantId, kind: "app", appId: manifest.id, scopes: ["*"], target: manifest.id, requestId: nextId("r") });
  const run = async <T>(fn: (ctx: WorkerContext) => T | Promise<T>, who: Principal): Promise<T> => {
    const waiting: Promise<unknown>[] = [];
    const ctx: WorkerContext = { principal: who, waitUntil: (p) => void waiting.push(p) };
    const out = await fn(ctx);
    await Promise.all(waiting);
    return out;
  };

  return {
    env: env as WorkerEnv<Env>,
    queues,
    audits,
    principal,
    async fetch(worker, input, init = {}) {
      if (!worker.fetch) throw new TypeError("the worker has no fetch handler");
      const { principal: who, ...rest } = init;
      const request = input instanceof Request ? new Request(input, rest) : new Request(new URL(input, TEST_ORIGIN), rest);
      return run((ctx) => worker.fetch!(request, env as WorkerEnv<Env>, ctx as never), principal(who));
    },
    async scheduled(worker, name, event = {}) {
      const schedule = manifest.schedules?.find((s) => s.name === name);
      if (!schedule) throw new TypeError("rootstock.json has no schedule " + name);
      if (!worker.scheduled) throw new TypeError("the worker has no scheduled handler");
      await run((ctx) => worker.scheduled!({ name, cron: schedule.cron, scheduledTime: now(), attempt: 1, ...event }, env as WorkerEnv<Env>, ctx as never), asApp());
    },
    async deliver(worker, binding) {
      const queue = queues[binding];
      if (!queue) throw new TypeError("rootstock.json has no queue " + binding);
      if (!worker.queue) throw new TypeError("the worker has no queue handler");
      const batch = queue.pending.splice(0, queue.pending.length);
      const state = new Map<string, boolean>();
      let all: boolean | undefined;
      const messages: QueueMessage[] = batch.map((m) => {
        m.attempts++;
        return { id: m.id, body: m.body, attempts: m.attempts, timestamp: m.timestamp, ack: () => void state.set(m.id, true), retry: () => void state.set(m.id, false) };
      });
      let threw = false;
      try {
        await run((ctx) => worker.queue!({ queue: binding, messages, ackAll: () => void (all = true), retryAll: () => void (all = false) }, env as WorkerEnv<Env>, ctx as never), asApp());
      } catch {
        threw = true;
      }
      const acked: string[] = [];
      const retried: string[] = [];
      for (const m of batch) {
        if (state.get(m.id) ?? all ?? !threw) acked.push(m.id);
        else {
          retried.push(m.id);
          queue.pending.push(m);
        }
      }
      return { acked, retried };
    },
    close() {
      for (const db of databases) db.close();
    },
  };
}
