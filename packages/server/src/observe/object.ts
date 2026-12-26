/*
 * The log of one app: requests, platform events and what its worker logged, in one SQLite Durable
 * Object per (tenant, app). A ring buffer: past MAX_ENTRIES or RETENTION_MS the oldest entries go.
 */
import { DurableObject } from "cloudflare:workers";
import type { LogEntry, LogEntryType, LogPage } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";

/** Entries kept per app. */
export const MAX_ENTRIES = 5000;
/** Entries older than this are dropped. */
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Most entries one page returns. */
export const MAX_PAGE = 1000;

/** An entry before the log numbered it. */
export type NewLogEntry = LogEntry extends infer E ? (E extends LogEntry ? Omit<E, "id"> : never) : never;

export interface LogQuery {
  limit: number;
  /** Entries after this id, oldest first. */
  after?: number;
  /** Entries before this id; without after, the newest ones. */
  before?: number;
  type?: LogEntryType;
  requestId?: string;
}

type Row = { seq: number; data: string };

export class LogObject extends DurableObject<PlatformEnv> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: PlatformEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL, request_id TEXT, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS entries_request ON entries (request_id) WHERE request_id IS NOT NULL;
    `);
  }

  append(entries: NewLogEntry[]): void {
    if (!entries.length) return;
    this.ctx.storage.transactionSync(() => {
      for (const e of entries) this.sql.exec("INSERT INTO entries (at, type, request_id, data) VALUES (?, ?, ?, ?)", e.at, e.type, e.requestId ?? null, JSON.stringify(e));
      const last = this.sql.exec<{ seq: number }>("SELECT max(seq) AS seq FROM entries").one().seq;
      this.sql.exec("DELETE FROM entries WHERE seq <= ? OR at < ?", last - MAX_ENTRIES, Date.now() - RETENTION_MS);
    });
  }

  query(q: LogQuery): LogPage {
    const where: string[] = [];
    const args: SqlStorageValue[] = [];
    if (q.after !== undefined) where.push("seq > ?"), args.push(q.after);
    if (q.before !== undefined) where.push("seq < ?"), args.push(q.before);
    if (q.type) where.push("type = ?"), args.push(q.type);
    if (q.requestId) where.push("request_id = ?"), args.push(q.requestId);
    const limit = Math.min(Math.max(1, q.limit), MAX_PAGE);
    // After a cursor: the next ones. Otherwise: the newest ones, returned oldest first.
    const order = q.after !== undefined ? "ASC" : "DESC";
    const rows = this.sql
      .exec<Row>(`SELECT seq, data FROM entries ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seq ${order} LIMIT ?`, ...args, limit)
      .toArray();
    if (order === "DESC") rows.reverse();
    const items = rows.map((r) => ({ id: String(r.seq), ...(JSON.parse(r.data) as NewLogEntry) }) as LogEntry);
    const cursor = items.length ? items[items.length - 1]!.id : q.after !== undefined ? String(q.after) : this.lastId();
    return { items, ...(cursor ? { cursor } : {}) };
  }

  /** Remove every entry (the app's data is deleted). */
  clear(): void {
    this.sql.exec("DELETE FROM entries");
  }

  private lastId(): string | undefined {
    const seq = this.sql.exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM entries").one().seq;
    return seq === null ? undefined : String(seq);
  }
}
