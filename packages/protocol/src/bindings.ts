/*
 * The binding interfaces an app worker sees in env. Shapes follow Cloudflare's D1, R2, KV and
 * Queues, cut to what every Rootstock platform guarantees. What a platform cannot guarantee is
 * not in these interfaces; a binding the host did not grant is absent from env.
 */
import type { AppAuditEntry } from "./audit.js";

// ---- SQL (a D1 subset, SQLite dialect) ----
export type SqlValue = null | number | string | ArrayBuffer | Uint8Array;

export interface SqlDatabase {
  prepare(sql: string): SqlStatement;
  /**
   * Atomic: every statement succeeds or none does. The only transaction there is. With
   * options.expect, the batch also rolls back when a statement changes or returns another number
   * of rows than expected (E_SQL with detail.failedExpectation): "take 3 from stock only if there
   * are 3", "post both entries only if the account exists".
   */
  batch<T = Record<string, SqlValue>>(statements: SqlStatement[], options?: SqlBatchOptions): Promise<SqlResult<T>[]>;
  /** Several statements without parameters, for maintenance. Not atomic. */
  exec(sql: string): Promise<{ count: number; durationMs: number }>;
  /**
   * The same database, where a statement that reads more rows than the budget fails with
   * E_SQL_BUDGET_EXCEEDED and its writes are rolled back (in a batch, the whole batch's). A
   * statement is checked as it returns rows and once more when it is done, so one that returns
   * nothing until the end (an aggregate, a sort, a write) is stopped only then. exec() takes no
   * budget. E_REQUEST_INVALID unless rowsRead is a positive integer.
   */
  withBudget(budget: SqlBudget): SqlDatabase;
}

/** What one statement may do. */
export interface SqlBudget {
  /** Rows it may read (meta.rowsRead), a positive integer. */
  rowsRead: number;
}

export interface SqlStatement {
  bind(...values: SqlValue[]): SqlStatement;
  all<T = Record<string, SqlValue>>(): Promise<SqlResult<T>>;
  first<T = Record<string, SqlValue>>(): Promise<T | null>;
  first<T = SqlValue>(column: string): Promise<T | null>;
  run(): Promise<SqlResult<never>>;
  raw<T = SqlValue[]>(options?: { columnNames?: boolean }): Promise<T[]>;
}

export interface SqlBatchOptions {
  /** Conditions on the batch's statements; the first that does not hold rolls the whole batch back. At most one per statement. */
  expect?: SqlExpectation[];
}

/** A condition on one statement of a batch, checked right after it runs. */
export interface SqlExpectation {
  /** The statement, by its position in the batch (0 is the first). */
  index: number;
  /** Rows it changed (meta.changes): exactly this many, or within min and max. */
  changes?: number | SqlRange;
  /** Rows it returned. */
  rows?: number | SqlRange;
}

export interface SqlRange {
  min?: number;
  max?: number;
}

export interface SqlResult<T> {
  results: T[];
  meta: { changes: number; lastRowId: number; rowsRead: number; rowsWritten: number; durationMs: number };
}

// ---- Blob (an R2 subset) ----
export interface BlobConditional {
  etagMatches?: string;
  etagDoesNotMatch?: string;
}

export interface BlobMeta {
  key: string;
  size: number;
  etag: string;
  /** Epoch milliseconds. */
  uploaded: number;
  contentType?: string;
  meta?: Record<string, string>;
}

export interface BlobObject extends BlobMeta {
  body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

export interface BlobStore {
  get(key: string, options?: { range?: { offset: number; length?: number }; onlyIf?: BlobConditional }): Promise<BlobObject | null>;
  head(key: string): Promise<BlobMeta | null>;
  /** Resolves to null when onlyIf is not met. */
  put(
    key: string,
    body: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
    options?: { contentType?: string; meta?: Record<string, string>; onlyIf?: BlobConditional },
  ): Promise<BlobMeta | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number; delimiter?: "/" }): Promise<{
    objects: BlobMeta[];
    prefixes: string[];
    cursor?: string;
  }>;
}

// ---- KV (eventually consistent, last write wins, no compare-and-swap) ----
export interface KvStore {
  get(key: string): Promise<string | null>;
  get(key: string, type: "text"): Promise<string | null>;
  get<T = unknown>(key: string, type: "json"): Promise<T | null>;
  get(key: string, type: "arrayBuffer"): Promise<ArrayBuffer | null>;
  getWithMetadata<M = unknown>(key: string): Promise<{ value: string | null; metadata: M | null }>;
  put(key: string, value: string | ArrayBuffer, options?: { ttlSeconds?: number; metadata?: unknown }): Promise<void>;
  delete(key: string): Promise<void>;
  list<M = unknown>(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: { name: string; expiration?: number; metadata?: M }[];
    /** true on the last page; otherwise pass cursor for the next one. */
    list_complete: boolean;
    cursor?: string;
  }>;
}

// ---- Queue (at least once, no ordering) ----
export interface Queue<T = unknown> {
  send(body: T, options?: { delaySeconds?: number; dedupKey?: string }): Promise<void>;
  sendBatch(messages: { body: T; delaySeconds?: number; dedupKey?: string }[]): Promise<void>;
}

export interface QueueMessage<T = unknown> {
  id: string;
  body: T;
  attempts: number;
  /** Epoch milliseconds. */
  timestamp: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface MessageBatch<T = unknown> {
  queue: string;
  messages: QueueMessage<T>[];
  ackAll(): void;
  retryAll(options?: { delaySeconds?: number }): void;
}

// ---- Cron ----
export interface ScheduledEvent {
  name: string;
  cron: string;
  /** Epoch milliseconds. */
  scheduledTime: number;
  attempt: number;
}

// ---- Platform (env.RS) ----
export interface AppFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface RootstockPlatform {
  readonly tenantId: string;
  readonly appId: string;
  readonly deployment: { id: string; digest: string; version: string };
  /**
   * Another app's backend, through the gateway. While handling a user's request the user's
   * delegation propagates (and this app joins the chain); { as: "app" } uses this app's own permissions.
   */
  app(appId: string, options?: { as?: "app" }): AppFetcher;
  /** The host backend, with a short-lived token (aud "host") the gateway issues. */
  host(options?: { as?: "app" }): AppFetcher;
  /** Act for a user without a request from them. Needs an offline grant and the user's offline consent. */
  asUser(userId: string): Pick<RootstockPlatform, "app" | "host">;
  /** The host's decision on each resource this app asked for. */
  readonly resources: Record<string, { granted: boolean; reason?: string }>;
  /**
   * Append an entry to the tenant's audit log, as this app: the platform adds the user, chain and
   * request it acts for. Append only. Rejects with E_REQUEST_INVALID (not an entry, or over 4 KiB)
   * and E_RATE_LIMITED (too many for this app, or for this user of it).
   */
  audit(entry: AppAuditEntry): Promise<void>;
}
