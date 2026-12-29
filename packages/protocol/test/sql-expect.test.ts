import { describe, expect, it } from "vitest";
import { batchExpectations, checkBudget, checkExpectation, READ_FROM_ROWS_READ, readerBudget, sqlBudget } from "../src/sql-expect.js";

describe("batch expectations", () => {
  it("are checked for shape: a statement of the batch, once, with changes or rows as a count or a range", () => {
    expect(batchExpectations(undefined, 2)).toEqual([]);
    expect(batchExpectations([{ index: 1, changes: 1 }, { index: 0, rows: { min: 1 } }], 2)).toEqual([{ index: 1, changes: 1 }, { index: 0, rows: { min: 1 } }]);
    for (const bad of [{}, [{ index: 2, changes: 1 }], [{ index: 0 }], [{ index: 0, changes: -1 }], [{ index: 0, changes: 1.5 }], [{ index: 0, rows: {} }], [{ index: 0, rows: { least: 1 } }], [{ index: 0, changes: 1, when: "x" }], [{ index: 0, changes: 1 }, { index: 0, rows: 1 }]]) {
      expect(() => batchExpectations(bad, 2)).toThrow(expect.objectContaining({ code: "E_REQUEST_INVALID" }));
    }
  });

  it("hold, or throw the error that rolls the batch back", () => {
    const e = batchExpectations([{ index: 0, changes: 1 }, { index: 1, rows: { min: 1, max: 3 } }], 3);
    expect(() => checkExpectation(e, 0, { changes: 1, rows: 0 })).not.toThrow();
    expect(() => checkExpectation(e, 2, { changes: 9, rows: 9 })).not.toThrow();
    expect(() => checkExpectation(e, 1, { changes: 0, rows: 4 })).toThrow(expect.objectContaining({ code: "E_SQL", detail: { cause: "expectation not met", failedExpectation: { index: 1, rows: { min: 1, max: 3 }, actual: 4 } } }));
    expect(() => checkExpectation(e, 0, { changes: 0, rows: 0 })).toThrow(/statement 0 changed 0 rows, not 1/);
  });
});

describe("statement budgets", () => {
  it("are { rowsRead }, a positive integer", () => {
    expect(sqlBudget(undefined)).toBeUndefined();
    expect(sqlBudget({ rowsRead: 100 })).toEqual({ rowsRead: 100 });
    expect(readerBudget(undefined)).toEqual({ rowsRead: READ_FROM_ROWS_READ });
    expect(readerBudget({ rowsRead: 100 })).toEqual({ rowsRead: 100 });
    expect(readerBudget({ rowsRead: READ_FROM_ROWS_READ * 2 })).toEqual({ rowsRead: READ_FROM_ROWS_READ });
    for (const bad of [null, 100, {}, { rowsRead: 0 }, { rowsRead: 1.5 }, { rowsRead: "100" }, { rowsRead: 100, ms: 5 }]) {
      expect(() => sqlBudget(bad)).toThrow(expect.objectContaining({ code: "E_REQUEST_INVALID" }));
    }
  });

  it("hold up to the budget, and throw past it", () => {
    expect(() => checkBudget(undefined, 1e9)).not.toThrow();
    expect(() => checkBudget({ rowsRead: 10 }, 10)).not.toThrow();
    expect(() => checkBudget({ rowsRead: 10 }, 11)).toThrow(expect.objectContaining({ code: "E_SQL_BUDGET_EXCEEDED", detail: { budget: { rowsRead: 10 }, rowsRead: 11 } }));
  });
});
