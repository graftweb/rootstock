import { RootstockError } from "./errors.js";

/*
 * SQL text split into statements, for imports: the server runs an export's sql/<binding>.sql in
 * batches, and the CLI cuts a large file into requests at statement boundaries.
 */

/**
 * Splits SQL text into statements as it arrives. A ";" ends a statement unless it is inside a
 * string, a quoted name, a comment, or a BEGIN … END (trigger body) or CASE … END, as the
 * server's SQL check reads it. Text that may continue in the next chunk waits for it.
 */
export class StatementSplitter {
  private text = "";

  push(chunk: string): string[] {
    this.text += chunk;
    return this.take(false);
  }

  /** The statements left; throws when text remains that is not a whole statement. */
  end(): string[] {
    const out = this.take(true, true);
    if (this.text.trim() !== "") throw new RootstockError("E_INVALID_REQUEST", "the SQL ends inside a statement", { tail: this.text.slice(0, 200) });
    return out;
  }

  private take(final: boolean, closeLast = false): string[] {
    const t = this.text;
    const out: string[] = [];
    let start = 0;
    let depth = 0;
    let first = true;
    let i = start;
    scan: while (i < t.length) {
      const c = t[i]!;
      if (c === "'" || c === '"' || c === "`" || c === "[") {
        const close = c === "[" ? "]" : c;
        let j = i + 1;
        for (;;) {
          const k = t.indexOf(close, j);
          if (k < 0) break scan;
          if (close !== "]" && t[k + 1] === close) {
            j = k + 2;
            continue;
          }
          if (close !== "]" && k + 1 === t.length && !final) break scan; // a doubled quote may follow
          i = k + 1;
          break;
        }
        first = false;
      } else if (c === "-" && t[i + 1] === "-") {
        const k = t.indexOf("\n", i);
        if (k < 0) {
          if (!final) break;
          i = t.length;
        } else i = k + 1;
      } else if (c === "/" && t[i + 1] === "*") {
        const k = t.indexOf("*/", i + 2);
        if (k < 0) break;
        i = k + 2;
      } else if (/[A-Za-z_]/.test(c)) {
        let j = i + 1;
        while (j < t.length && /[A-Za-z0-9_$]/.test(t[j]!)) j++;
        if (j === t.length && !final) break;
        const word = t.slice(i, j).toUpperCase();
        if (word === "CASE" || (word === "BEGIN" && !first)) depth++;
        else if (word === "END" && depth > 0) depth--;
        first = false;
        i = j;
      } else if (c === ";" && depth === 0) {
        out.push(t.slice(start, i + 1));
        start = i + 1;
        first = true;
        i++;
      } else {
        if (!/\s/.test(c)) first = false;
        i++;
      }
    }
    if (closeLast && start < t.length && t.slice(start).trim() !== "" && i >= t.length && depth === 0) {
      out.push(t.slice(start));
      start = t.length;
    }
    this.text = t.slice(start);
    return out;
  }
}
