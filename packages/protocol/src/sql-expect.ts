/*
 * Batch expectations (SqlBatchOptions.expect) and statement budgets (SqlDatabase.withBudget):
 * checked by the platform's SQL object and by @graftweb/rootstock/testing alike, so that a
 * statement or a batch fails for the same reasons in both.
 */
import type { SqlBudget, SqlExpectation, SqlRange } from "./bindings.js";
import { RootstockError } from "./errors.js";

function validRange(v: unknown): v is number | SqlRange {
  const count = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 0;
  if (count(v)) return true;
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  if (Object.keys(r).some((k) => k !== "min" && k !== "max")) return false;
  if (r.min !== undefined && !count(r.min)) return false;
  if (r.max !== undefined && !count(r.max)) return false;
  return r.min !== undefined || r.max !== undefined;
}

/** The expectations of a batch of `count` statements, checked; E_REQUEST_INVALID when they are not that. */
export function batchExpectations(expect: unknown, count: number): SqlExpectation[] {
  if (expect === undefined) return [];
  if (!Array.isArray(expect)) throw new RootstockError("E_REQUEST_INVALID", "expect must be a list of { index, changes?, rows? }");
  const seen = new Set<number>();
  return expect.map((raw, i) => {
    const e = raw as Record<string, unknown> | null;
    const bad = (what: string) => new RootstockError("E_REQUEST_INVALID", "expect[" + i + "]: " + what);
    if (e === null || typeof e !== "object") throw bad("must be { index, changes?, rows? }");
    if (Object.keys(e).some((k) => k !== "index" && k !== "changes" && k !== "rows")) throw bad("has a field other than index, changes and rows");
    if (typeof e.index !== "number" || !Number.isInteger(e.index) || e.index < 0 || e.index >= count) throw bad("index must be the position of a statement of the batch");
    if (seen.has(e.index)) throw bad("statement " + e.index + " has two expectations");
    seen.add(e.index);
    if (e.changes === undefined && e.rows === undefined) throw bad("needs changes or rows");
    for (const k of ["changes", "rows"] as const) if (e[k] !== undefined && !validRange(e[k])) throw bad(k + " must be a count, or { min?, max? }");
    return { index: e.index, ...(e.changes !== undefined ? { changes: e.changes as number | SqlRange } : {}), ...(e.rows !== undefined ? { rows: e.rows as number | SqlRange } : {}) };
  });
}

function holds(expected: number | SqlRange, actual: number): boolean {
  if (typeof expected === "number") return actual === expected;
  return (expected.min === undefined || actual >= expected.min) && (expected.max === undefined || actual <= expected.max);
}

/** Throws the error that rolls a batch back when statement `index`'s outcome does not meet its expectation. */
export function checkExpectation(expect: readonly SqlExpectation[], index: number, outcome: { changes: number; rows: number }): void {
  const e = expect.find((x) => x.index === index);
  if (!e) return;
  for (const k of ["changes", "rows"] as const) {
    const expected = e[k];
    if (expected === undefined || holds(expected, outcome[k])) continue;
    const failedExpectation = { index, [k]: expected, actual: outcome[k] };
    throw new RootstockError("E_SQL", "the batch was rolled back: statement " + index + (k === "changes" ? " changed " : " returned ") + outcome[k] + " rows, not " + JSON.stringify(expected), {
      cause: "expectation not met",
      failedExpectation,
    });
  }
}

/** A statement budget, checked; undefined for none, E_REQUEST_INVALID when it is not one. */
export function sqlBudget(budget: unknown): SqlBudget | undefined {
  if (budget === undefined) return undefined;
  const b = budget as Record<string, unknown> | null;
  const valid =
    b !== null && typeof b === "object" && !Array.isArray(b) && Object.keys(b).every((k) => k === "rowsRead") && typeof b.rowsRead === "number" && Number.isSafeInteger(b.rowsRead) && b.rowsRead > 0;
  if (!valid) throw new RootstockError("E_REQUEST_INVALID", "a SQL budget is { rowsRead }, a positive integer");
  return { rowsRead: b.rowsRead as number };
}

/**
 * The most rows a statement on a readFrom binding reads: it runs on the owner's database, which it must not hold up.
 * A reader's own smaller budget applies.
 */
export const READ_FROM_ROWS_READ = 1_000_000;

/** The budget a statement on a readFrom binding runs with: the reader's, never more than READ_FROM_ROWS_READ. */
export function readerBudget(budget: SqlBudget | undefined): SqlBudget {
  return { rowsRead: Math.min(budget?.rowsRead ?? READ_FROM_ROWS_READ, READ_FROM_ROWS_READ) };
}

/** Throws E_SQL_BUDGET_EXCEEDED when a statement has read more rows than its budget. */
export function checkBudget(budget: SqlBudget | undefined, rowsRead: number): void {
  if (budget === undefined || rowsRead <= budget.rowsRead) return;
  throw new RootstockError("E_SQL_BUDGET_EXCEEDED", "the statement read more than " + budget.rowsRead + " rows; it was stopped and its writes rolled back", {
    budget: { rowsRead: budget.rowsRead },
    rowsRead,
  });
}
