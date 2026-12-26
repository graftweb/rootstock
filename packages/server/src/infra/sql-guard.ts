import { RootstockError } from "@graftweb/rootstock-protocol";

/*
 * What an app may run on its SQL binding, checked before SQLite sees the text. SQLite (and the
 * Durable Object's authorizer) is the real boundary; this check gives the documented error
 * codes and keeps the platform's own tables out of reach.
 */

export interface Statement {
  /** The first keyword, upper case ("SELECT", "INSERT", …). */
  keyword: string;
  /** Whether the statement may write. */
  writes: boolean;
}

const TRANSACTION = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"]);
const FORBIDDEN = new Set(["ATTACH", "DETACH", "VACUUM"]);
const READ_KEYWORDS = new Set(["SELECT", "EXPLAIN", "VALUES", "WITH"]);
const WRITE_WORDS = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "DROP", "ALTER"]);
/** Pragmas an app may read. "defer_foreign_keys" may also be set, as on D1. */
const READ_PRAGMAS = new Set([
  "table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo",
  "foreign_key_list", "foreign_key_check", "integrity_check", "quick_check", "foreign_keys", "defer_foreign_keys",
]);
/** Names reserved for the platform (migrations) and the runtime (Durable Object internals). */
const RESERVED_PREFIXES = ["_rootstock_", "_cf_"];

interface Token {
  kind: "word" | "quoted" | "symbol";
  text: string;
  /** The offset just past the token in the SQL text. */
  end: number;
}

/** Split SQL into tokens, dropping comments, whitespace and string literals. */
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === "'") {
      i = skipQuoted(sql, i, "'");
      tokens.push({ kind: "symbol", text: "'", end: i });
    } else if (c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      const end = skipQuoted(sql, i, close);
      tokens.push({ kind: "quoted", text: sql.slice(i + 1, end - 1).replaceAll(close + close, close), end });
      i = end;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(sql[j]!)) j++;
      tokens.push({ kind: "word", text: sql.slice(i, j), end: j });
      i = j;
    } else if (/\s/.test(c)) {
      i++;
    } else {
      tokens.push({ kind: "symbol", text: c, end: i + 1 });
      i++;
    }
  }
  return tokens;
}

/**
 * The text up to the end of its last statement: SQLite's multi-statement exec fails on a tail that holds only
 * comments ("SQL code did not contain a statement"), so trailing comments and whitespace go. "" when the text
 * has no statement at all.
 */
export function executable(sql: string): string {
  const tokens = tokenize(sql);
  return tokens.length ? sql.slice(0, tokens[tokens.length - 1]!.end) : "";
}

function skipQuoted(sql: string, start: number, close: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === close) {
      if (close !== "]" && sql[i + 1] === close) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  throw new RootstockError("E_SQL", "unterminated quoted text in SQL", { cause: "unterminated literal" });
}

/** Check every statement in `sql`. Throws E_SQL_TX_UNSUPPORTED or E_SQL; returns the statements. */
export function checkSql(sql: string): Statement[] {
  const statements: Statement[] = [];
  let current: Token[] = [];
  /*
   * A ";" inside a trigger body (BEGIN … END) or a CASE … END does not end the statement. BEGIN and END are
   * also valid identifiers in SQLite ("SELECT 1 AS begin"), so a BEGIN opens a body only in CREATE TRIGGER,
   * and the body closes at an END outside any CASE that is followed by ";" or the end of the text. Getting
   * this wrong in the other direction only splits too eagerly, and every piece is then checked on its own.
   */
  const tokens = tokenize(sql);
  let caseDepth = 0;
  let inBody = false;
  for (let i = 0; i <= tokens.length; i++) {
    const token = tokens[i] ?? ({ kind: "symbol", text: ";", end: sql.length } as Token);
    if (token.kind === "word") {
      const word = token.text.toUpperCase();
      if (word === "CASE") caseDepth++;
      else if (word === "END" && caseDepth > 0) caseDepth--;
      else if (word === "BEGIN" && !inBody && isTrigger(current)) inBody = true;
      else if (word === "END" && inBody) {
        const next = tokens[i + 1];
        if (next === undefined || (next.kind === "symbol" && next.text === ";")) inBody = false;
      }
    }
    if (token.kind === "symbol" && token.text === ";" && caseDepth === 0 && !inBody) {
      if (current.length > 0) statements.push(checkStatement(current));
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length > 0) statements.push(checkStatement(current));
  return statements;
}

/** Whether the statement so far is CREATE [TEMP|TEMPORARY] TRIGGER. */
function isTrigger(tokens: Token[]): boolean {
  const words = tokens.slice(0, 3).map((t) => (t.kind === "word" ? t.text.toUpperCase() : ""));
  if (words[0] !== "CREATE") return false;
  return words[1] === "TRIGGER" || ((words[1] === "TEMP" || words[1] === "TEMPORARY") && words[2] === "TRIGGER");
}

/** One statement, as prepare() takes. */
export function checkSingle(sql: string): Statement {
  const statements = checkSql(sql);
  if (statements.length !== 1) {
    throw new RootstockError("E_SQL", statements.length === 0 ? "no SQL statement" : "prepare() takes one statement; use batch() for several", {
      statements: statements.length,
    });
  }
  return statements[0]!;
}

function checkStatement(tokens: Token[]): Statement {
  for (const token of tokens) {
    if (token.kind === "word" || token.kind === "quoted") {
      const lower = token.text.toLowerCase();
      if (RESERVED_PREFIXES.some((p) => lower.startsWith(p))) {
        throw new RootstockError("E_SQL", `${token.text} is reserved for the platform`, { cause: "reserved name" });
      }
    }
  }
  const first = tokens.find((t) => t.kind === "word");
  const keyword = (first?.text ?? "").toUpperCase();
  if (TRANSACTION.has(keyword)) {
    throw new RootstockError("E_SQL_TX_UNSUPPORTED", `${keyword} is not supported`);
  }
  if (FORBIDDEN.has(keyword)) {
    throw new RootstockError("E_SQL", `${keyword} is not allowed`, { cause: "not authorized" });
  }
  if (keyword === "PRAGMA") {
    const words = tokens.filter((t) => t.kind === "word").map((t) => t.text.toLowerCase());
    const name = words[1] === "main" ? words[2] : words[1];
    const assigns = tokens.some((t) => t.kind === "symbol" && (t.text === "=" || t.text === "("));
    if (name === undefined || !READ_PRAGMAS.has(name) || (assigns && name !== "defer_foreign_keys" && !isTableArgument(name))) {
      throw new RootstockError("E_SQL", `PRAGMA ${name ?? ""} is not allowed`, { cause: "not authorized" });
    }
    return { keyword, writes: name === "defer_foreign_keys" && assigns };
  }
  const writes = READ_KEYWORDS.has(keyword)
    ? tokens.some((t) => t.kind === "word" && WRITE_WORDS.has(t.text.toUpperCase()))
    : true;
  return { keyword, writes };
}

/** Read pragmas that take a table or index name in parentheses. */
function isTableArgument(name: string): boolean {
  return name !== "foreign_keys" && name !== "defer_foreign_keys";
}
