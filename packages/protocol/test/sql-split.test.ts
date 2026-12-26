import { describe, expect, it } from "vitest";
import { StatementSplitter } from "../src/index.js";

function split(text: string, size: number): string[] {
  const s = new StatementSplitter();
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(...s.push(text.slice(i, i + size)));
  out.push(...s.end());
  return out.map((x) => x.trim());
}

const DUMP = [
  "CREATE TABLE \"we;ird\" (id INTEGER PRIMARY KEY, body TEXT, data BLOB);",
  "CREATE TRIGGER t AFTER INSERT ON \"we;ird\" BEGIN UPDATE \"we;ird\" SET body = CASE WHEN body IS NULL THEN 'x;' ELSE body END; END;",
  "INSERT INTO \"we;ird\" VALUES (1, 'it''s; a\nmulti-line; value', X'00ff');",
  "INSERT INTO \"we;ird\" VALUES (2, '', NULL); -- a comment; with a semicolon",
  "/* block; comment */ INSERT INTO [we;ird] VALUES (3, `q;`, NULL);",
].join("\n");

describe("StatementSplitter", () => {
  it("splits at top-level semicolons only, however the text is cut", () => {
    const whole = split(DUMP, DUMP.length);
    expect(whole).toHaveLength(5);
    expect(whole[1]).toMatch(/^CREATE TRIGGER .* END;$/s);
    expect(whole[2]).toContain("multi-line; value");
    for (const size of [1, 2, 3, 7, 64]) expect(split(DUMP, size)).toEqual(whole);
  });

  it("accepts a last statement without a semicolon and refuses a cut-off one", () => {
    expect(split("SELECT 1; SELECT 2", 4)).toEqual(["SELECT 1;", "SELECT 2"]);
    expect(() => split("INSERT INTO t VALUES ('open", 5)).toThrow(/ends inside a statement/);
    expect(() => split("CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1;", 5)).toThrow(/ends inside a statement/);
    expect(split("", 1)).toEqual([]);
  });
});
