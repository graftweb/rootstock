import { DurableObject } from "cloudflare:workers";
import { RootstockError, batchExpectations, checkBudget, checkExpectation, readerBudget, sqlBudget, type SqlBudget, type SqlResult, type SqlValue } from "@graftweb/rootstock-protocol";
import { colo } from "../colo.js";
import type { PlatformEnv } from "../env.js";
import { bookmark, restore } from "./pitr.js";
import { capture, type Result } from "./result.js";
import { checkSingle, checkSql, executable, type Statement } from "./sql-guard.js";

/*
 * An app's SQL database: one SQLite Durable Object per (tenant, app, binding). Same code and
 * behavior on workerd and Cloudflare. The only transaction is batch(); migrations run all
 * pending files in one transaction, so a failed deployment leaves the schema as it was.
 */

export interface SqlQuery {
  sql: string;
  params?: SqlValue[];
  mode: "all" | "first" | "run" | "raw";
  column?: string;
  columnNames?: boolean;
  /** SqlDatabase.withBudget's, when the app gave one. */
  budget?: SqlBudget;
}

export interface Migration {
  name: string;
  sql: string;
}

export interface MigrationOutcome {
  schemaVersion: number;
  applied: string[];
  dryRun: boolean;
}

export interface SqlUsage {
  bytes: number;
  rowsRead: number;
  rowsWritten: number;
  queries: number;
}

export interface AppliedMigration {
  name: string;
  sha256: string;
  appliedAt: number;
}

interface Counters {
  read: number;
  written: number;
  queries: number;
}

/** What a statement of a reader through readFrom may start with. */
const READ_ONLY_KEYWORDS = new Set(["SELECT", "WITH", "VALUES", "EXPLAIN", "PRAGMA"]);

function checkReadable(statement: Statement): void {
  if (!READ_ONLY_KEYWORDS.has(statement.keyword) || (statement.keyword === "PRAGMA" && statement.writes)) {
    throw new RootstockError("E_FORBIDDEN", "the database is read-only for this app: " + statement.keyword + " is not allowed", { keyword: statement.keyword });
  }
}

const MIGRATIONS_KEY = "rootstock:migrations";
const USAGE_KEY = "rootstock:usage";

/** How often usage counters are written. */
const USAGE_FLUSH_MS = 10_000;
/** Rows read per page when exporting. */
const DUMP_PAGE = 500;

export class SqlObject extends DurableObject<PlatformEnv> {
  private readonly sql: SqlStorage;
  private pending: Counters = { read: 0, written: 0, queries: 0 };
  private flushedAt = Date.now();
  /** Rows written since the object started, for the read-only check. */
  private written = 0;

  constructor(ctx: DurableObjectState, env: PlatformEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  /*
   * The platform's own records (applied migrations, usage counters) are in the object's key-value
   * storage, not in tables, so the app's schema and sqlite_master hold only the app's own objects.
   */
  private get records(): SyncKvStorage {
    return this.ctx.storage.kv;
  }

  private applied(): AppliedMigration[] {
    return this.records.get<AppliedMigration[]>(MIGRATIONS_KEY) ?? [];
  }

  /** Where this database runs (Cloudflare's colo), for GET /v1/tenants/{id}/placement. */
  colo(): Promise<string | null> {
    return colo();
  }

  /**
   * readOnly: another app reading through readFrom. Any write fails with E_FORBIDDEN and is rolled back, and every
   * statement has a budget (readerBudget).
   */
  query(query: SqlQuery, quota: number | null, readOnly = false): Promise<Result<unknown>> {
    return capture(() => {
      const statement = checkSingle(query.sql);
      const given = sqlBudget(query.budget);
      const budget = readOnly ? readerBudget(given) : given;
      const run = () => this.run(query.sql, query.params ?? [], statement, budget);
      const result = readOnly ? this.readOnly([statement], run) : this.atomic([statement], quota, budget, run);
      return shape(query, result);
    });
  }

  batch(
    queries: { sql: string; params?: SqlValue[] }[],
    quota: number | null,
    expect?: unknown,
    budget?: unknown,
    readOnly = false,
  ): Promise<Result<SqlResult<Record<string, SqlValue>>[]>> {
    return capture(() => {
      const statements = queries.map((q) => checkSingle(q.sql));
      if (readOnly) statements.forEach(checkReadable);
      const expectations = batchExpectations(expect, queries.length);
      const limit = readOnly ? readerBudget(sqlBudget(budget)) : sqlBudget(budget);
      let index = 0;
      try {
        return this.ctx.storage.transactionSync(() => {
          const before = this.sql.databaseSize;
          const written = this.written;
          const results = queries.map((q, i) => {
            index = i;
            const { results, meta } = this.run(q.sql, q.params ?? [], statements[i]!, limit);
            // Thrown inside the transaction: an expectation not met rolls the whole batch back.
            checkExpectation(expectations, i, { changes: meta.changes, rows: results.length });
            return { results, meta, success: true };
          });
          index = -1;
          if (readOnly) this.checkNoWrites(written);
          this.checkGrowth(before, quota);
          return results;
        });
      } catch (error) {
        if (error instanceof RootstockError && index >= 0) {
          throw new RootstockError(error.code, error.message, { ...error.detail, index });
        }
        throw error;
      }
    });
  }

  /** Not for a reader through readFrom: SQLite reports the rows written by a script's last statement only. */
  exec(text: string, quota: number | null, readOnly = false): Promise<Result<{ count: number; durationMs: number }>> {
    return capture(() => {
      if (readOnly) throw new RootstockError("E_FORBIDDEN", "exec() is not available on a read-only database; use prepare() or batch()");
      const statements = checkSql(text);
      const started = Date.now();
      const sql = executable(text);
      if (sql) {
        const run = () => {
          try {
            const cursor = this.sql.exec(sql);
            cursor.toArray();
            this.count(cursor.rowsRead, cursor.rowsWritten);
          } catch (error) {
            throw sqlError(error);
          }
        };
        this.atomic(statements, quota, undefined, run);
      }
      return { count: statements.length, durationMs: Date.now() - started };
    });
  }

  /**
   * Apply the migrations not applied yet, in name order, in one transaction. An applied
   * migration whose text changed, or that is missing from the list, fails with E_MIGRATION_CHANGED.
   * A dry run applies them and rolls back.
   */
  migrate(migrations: Migration[], options: { dryRun?: boolean } = {}): Promise<Result<MigrationOutcome>> {
    return capture(async () => {
      const sorted = [...migrations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const hashes = await Promise.all(sorted.map((m) => sha256(m.sql)));
      const records = this.applied();
      const applied = new Map(records.map((r) => [r.name, r.sha256]));
      const names = new Set(sorted.map((m) => m.name));
      for (const [name] of applied) {
        if (!names.has(name)) throw new RootstockError("E_MIGRATION_CHANGED", `applied migration ${name} is missing from the package`, { migration: name });
      }
      const pending: { migration: Migration; hash: string }[] = [];
      sorted.forEach((migration, i) => {
        const hash = hashes[i]!;
        const before = applied.get(migration.name);
        if (before === undefined) pending.push({ migration, hash });
        else if (before !== hash) throw new RootstockError("E_MIGRATION_CHANGED", `migration ${migration.name} was edited after it was applied`, { migration: migration.name });
      });
      for (const { migration } of pending) {
        try {
          checkSql(migration.sql);
        } catch (error) {
          throw migrationError(migration.name, error);
        }
      }
      const rollback = new RollbackSignal();
      try {
        this.ctx.storage.transactionSync(() => {
          for (const { migration } of pending) {
            const sql = executable(migration.sql);
            if (!sql) continue;
            try {
              this.sql.exec(sql).toArray();
            } catch (error) {
              throw migrationError(migration.name, sqlError(error));
            }
          }
          const now = Date.now();
          this.records.put(MIGRATIONS_KEY, [...records, ...pending.map((p) => ({ name: p.migration.name, sha256: p.hash, appliedAt: now }))]);
          if (options.dryRun) throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      }
      return { schemaVersion: applied.size + pending.length, applied: pending.map((p) => p.migration.name), dryRun: Boolean(options.dryRun) };
    });
  }

  /** The applied migrations, for export. */
  migrations(): Promise<Result<AppliedMigration[]>> {
    return capture(() => this.applied());
  }

  /** Import: the applied migrations of the exported database, so later deployments apply only newer ones. */
  setMigrations(records: AppliedMigration[]): Promise<Result<void>> {
    return capture(() => {
      this.records.put(MIGRATIONS_KEY, records);
    });
  }

  /** A point-in-time bookmark: now, or at a past time (pitr.ts). */
  bookmark(at?: number): Promise<Result<string>> {
    return bookmark(this.ctx.storage, at);
  }

  /** Go back to a bookmark: the database, migrations and counters as they were then. */
  restore(to: string): Promise<Result<void>> {
    return restore(this.ctx, to);
  }

  /** Delete the database: the app's tables, applied migrations and usage counters. */
  purge(): Promise<Result<void>> {
    return capture(async () => {
      this.pending = { read: 0, written: 0, queries: 0 };
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    });
  }

  usage(): Promise<Result<SqlUsage>> {
    return capture(() => {
      this.flushUsage();
      const u = this.records.get<Counters>(USAGE_KEY) ?? { read: 0, written: 0, queries: 0 };
      return { bytes: this.sql.databaseSize, rowsRead: u.read, rowsWritten: u.written, queries: u.queries };
    });
  }

  /** The app's tables, for export: CREATE statements, then rows as INSERT statements, page by page. */
  dump(cursor: { table?: string; offset?: number } = {}): Promise<Result<{ sql: string; next?: { table: string; offset: number } }>> {
    return capture(() => {
      const objects = this.sql
        .exec<{ type: string; name: string; tbl_name: string; sql: string | null }>(
          "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type = 'table' DESC, name",
        )
        .toArray();
      const tables = objects.filter((o) => o.type === "table").map((o) => o.name);
      const lines: string[] = [];
      if (cursor.table === undefined) {
        // Tables and views first; indexes and triggers after the rows, so importing the rows fires no trigger.
        for (const o of objects) if (o.sql && o.type !== "index" && o.type !== "trigger") lines.push(o.sql + ";");
        if (tables.length === 0) return { sql: lines.join("\n") };
        cursor = { table: tables[0]!, offset: 0 };
      }
      const table = cursor.table!;
      const offset = cursor.offset ?? 0;
      const rows = Array.from(this.sql.exec(`SELECT * FROM ${quoteIdent(table)} LIMIT ? OFFSET ?`, DUMP_PAGE, offset).raw());
      for (const row of rows) lines.push(`INSERT INTO ${quoteIdent(table)} VALUES (${row.map(literal).join(", ")});`);
      let next: { table: string; offset: number } | undefined;
      if (rows.length === DUMP_PAGE) next = { table, offset: offset + DUMP_PAGE };
      else {
        const after = tables[tables.indexOf(table) + 1];
        if (after !== undefined) next = { table: after, offset: 0 };
        else for (const o of objects) if (o.sql && (o.type === "index" || o.type === "trigger")) lines.push(o.sql + ";");
      }
      return { sql: lines.join("\n"), next };
    });
  }

  /**
   * The quota is a hard limit: writes run in a transaction that is rolled back when it leaves the
   * database larger than before and over its quota. Writes that do not grow it (a DELETE, an
   * UPDATE in place) succeed even over the quota, so that an app can free space. Writes with a
   * budget run in one too, so that a statement stopped for its budget leaves nothing behind.
   */
  private atomic<T>(statements: Statement[], quota: number | null, budget: SqlBudget | undefined, fn: () => T): T {
    if ((quota === null && budget === undefined) || !statements.some((s) => s.writes)) return fn();
    return this.ctx.storage.transactionSync(() => {
      const before = this.sql.databaseSize;
      const result = fn();
      this.checkGrowth(before, quota);
      return result;
    });
  }

  /**
   * For a reader through readFrom: statements that start as writes are refused before they run;
   * the rest (a SELECT, or a WITH that may end in a write) run in a transaction that is rolled
   * back when SQLite reports a row written.
   */
  private readOnly<T>(statements: Statement[], fn: () => T): T {
    statements.forEach(checkReadable);
    return this.ctx.storage.transactionSync(() => {
      const written = this.written;
      const result = fn();
      this.checkNoWrites(written);
      return result;
    });
  }

  private checkNoWrites(before: number): void {
    if (this.written <= before) return;
    // Rolled back, so not the owner's usage.
    this.pending.written = Math.max(0, this.pending.written - (this.written - before));
    this.written = before;
    throw new RootstockError("E_FORBIDDEN", "the database is read-only for this app; the write was rolled back");
  }

  private checkGrowth(before: number, quota: number | null): void {
    const after = this.sql.databaseSize;
    if (quota !== null && after > quota && after > before) {
      throw new RootstockError("E_QUOTA_EXCEEDED", "the write would take the database over its quota; it was rolled back", { bytes: after, quota });
    }
  }

  private run(sql: string, params: SqlValue[], statement: Statement, budget?: SqlBudget): SqlResult<Record<string, SqlValue>> & { columns: string[]; rows: SqlValue[][] } {
    const started = Date.now();
    let cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
    const rows: SqlValue[][] = [];
    try {
      cursor = this.sql.exec(sql, ...params.map(param));
      // Rows come one SQLite step at a time, so a budget stops a statement as it returns rows.
      for (const row of cursor.raw()) {
        rows.push(row as SqlValue[]);
        checkBudget(budget, cursor.rowsRead);
      }
      checkBudget(budget, cursor.rowsRead);
    } catch (error) {
      throw sqlError(error);
    }
    const columns = cursor.columnNames;
    const status = this.sql.exec<{ changes: number; last: number }>("SELECT changes() AS changes, last_insert_rowid() AS last").one();
    this.count(cursor.rowsRead, cursor.rowsWritten);
    const results = rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i] ?? null])));
    return {
      results,
      columns,
      rows,
      meta: {
        changes: DML.has(statement.keyword) || (statement.keyword === "WITH" && statement.writes) ? status.changes : 0,
        lastRowId: status.last,
        rowsRead: cursor.rowsRead,
        rowsWritten: cursor.rowsWritten,
        durationMs: Date.now() - started,
      },
    };
  }

  /** Counters are kept in memory and written at most every few seconds, so reads stay reads. */
  private count(read: number, written: number): void {
    this.written += written;
    this.pending.read += read;
    this.pending.written += written;
    this.pending.queries += 1;
    if (Date.now() - this.flushedAt > USAGE_FLUSH_MS) this.flushUsage();
  }

  private flushUsage(): void {
    const { read, written, queries } = this.pending;
    this.flushedAt = Date.now();
    if (queries === 0) return;
    const u = this.records.get<Counters>(USAGE_KEY) ?? { read: 0, written: 0, queries: 0 };
    this.records.put(USAGE_KEY, { read: u.read + read, written: u.written + written, queries: u.queries + queries });
    this.pending = { read: 0, written: 0, queries: 0 };
  }
}

class RollbackSignal {}

/** Statements whose changes() count is theirs. */
const DML = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE"]);

function shape(query: SqlQuery, result: ReturnType<SqlObject["run"]>): unknown {
  switch (query.mode) {
    case "all":
      return { results: result.results, meta: result.meta, success: true };
    case "run":
      return { results: [], meta: result.meta, success: true };
    case "raw":
      return query.columnNames ? [result.columns, ...result.rows] : result.rows;
    case "first": {
      const row = result.results[0];
      if (row === undefined) return null;
      if (query.column === undefined) return row;
      if (!(query.column in row)) throw new RootstockError("E_SQL", `no column ${query.column} in the result`, { cause: "column not found" });
      return row[query.column];
    }
  }
}

function param(value: SqlValue): SqlStorageValue {
  if (value instanceof Uint8Array) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  return value;
}

function sqlError(error: unknown): RootstockError {
  if (error instanceof RootstockError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/BEGIN TRANSACTION|SAVEPOINT/.test(message)) return new RootstockError("E_SQL_TX_UNSUPPORTED", "transactions are not supported");
  return new RootstockError("E_SQL", message, { cause: message });
}

function migrationError(name: string, error: unknown): RootstockError {
  const cause = error instanceof Error ? error.message : String(error);
  return new RootstockError("E_MIGRATION_FAILED", `migration ${name} failed: ${cause}`, { migration: name, cause });
}

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function quoteIdent(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

function literal(value: SqlStorageValue | SqlValue): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "string") return "'" + value.replaceAll("'", "''") + "'";
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return "X'" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("") + "'";
}
