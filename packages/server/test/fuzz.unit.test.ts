import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { RootstockError } from "@graftweb/rootstock-protocol";
import { readZip } from "../src/control/zip.js";
import { zipStream } from "../src/infra/zip.js";
import { isBlockedHost } from "../src/runtime/egress.js";
import { checkSingle, checkSql } from "../src/infra/sql-guard.js";

/*
 * Property-based checks of the parsers that see untrusted input: the SQL guard, the package ZIP
 * reader and the egress address check.
 */

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    if (!(error instanceof RootstockError)) throw error;
    return error.code;
  }
};

describe("SQL guard (fuzz)", () => {
  const words = [
    "SELECT",
    "select",
    "begin",
    "BEGIN",
    "end",
    "END",
    "case",
    "CASE",
    "when",
    "then",
    "else",
    "create",
    "trigger",
    "temp",
    "insert",
    "into",
    "values",
    "attach",
    "vacuum",
    "pragma",
    "t",
    "x",
    "1",
    "AS",
    "FROM",
    "WHERE",
  ];
  const piece = fc.oneof(fc.constantFrom(...words), fc.constantFrom(";", "(", ")", ",", "=", "*", "'", '"', "`", "[", "]", "--", "/*", "*/", "\n", " "), fc.string({ maxLength: 4 }));
  const soup = fc.array(piece, { maxLength: 40 }).map((p) => p.join(" "));

  it("only ever throws RootstockError", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), soup), (sql) => {
        codeOf(() => checkSql(sql));
        codeOf(() => checkSingle(sql));
      }),
      { numRuns: 2000 },
    );
  });

  const quote = (name: string) => fc.constantFrom(name, '"' + name + '"', "`" + name + "`", "[" + name + "]");
  const reserved = fc.tuple(fc.constantFrom("_rootstock_", "_ROOTSTOCK_", "_Rootstock_", "_cf_", "_CF_"), fc.stringMatching(/^[a-z0-9_]{0,8}$/)).chain(([p, s]) => quote(p + s));

  it("keeps reserved names out wherever they appear", () => {
    const templates = [
      (n: string) => "SELECT * FROM " + n,
      (n: string) => "INSERT INTO " + n + " VALUES (1)",
      (n: string) => "SELECT 1; DROP TABLE " + n,
      (n: string) => "WITH a AS (SELECT * FROM " + n + ") SELECT * FROM a",
      (n: string) => "CREATE TRIGGER tr AFTER INSERT ON t BEGIN DELETE FROM " + n + "; END",
      (n: string) => "PRAGMA table_info(" + n + ")",
      (n: string) => "SELECT 1 AS begin; SELECT * FROM " + n + "; SELECT 1 AS end",
    ];
    fc.assert(
      fc.property(reserved, fc.constantFrom(...templates), (name, template) => {
        expect(codeOf(() => checkSql(template(name)))).toBe("E_SQL");
      }),
    );
  });

  const hidden = fc.constantFrom("ATTACH DATABASE 'x' AS y", "VACUUM", "BEGIN", "COMMIT", "DETACH y", "SELECT * FROM _rootstock_migrations", "; ROLLBACK");

  it("does not see keywords inside strings and comments", () => {
    const hide = fc.constantFrom(
      (s: string) => "'" + s.replaceAll("'", "''") + "'",
      (s: string) => "/* " + s + " */",
      (s: string) => "-- " + s + "\n",
    );
    fc.assert(
      fc.property(hidden, hide, (s, h) => {
        const statements = checkSql("SELECT " + h(s) + " 1");
        expect(statements).toEqual([{ keyword: "SELECT", writes: false }]);
      }),
    );
  });

  // BEGIN and END are also identifiers in SQLite, so they must not hide a ";" from the guard.
  const identifier = fc.constantFrom("begin", "BEGIN", "end", "End", "case_", "endx");
  const benign = identifier.chain((id) =>
    fc.constantFrom(
      "SELECT 1 AS " + id,
      "SELECT " + id + " FROM t",
      "CREATE TABLE " + id + " (" + id + " TEXT)",
      "UPDATE t SET " + id + " = 1",
      "SELECT CASE WHEN x THEN 1 END AS " + id,
      "CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET x = CASE WHEN 1 THEN 2 END; END",
    ),
  );
  const smuggled = fc.constantFrom("ATTACH DATABASE 'x' AS y", "VACUUM", "BEGIN", "COMMIT", "SAVEPOINT s", "DETACH y");

  it("cannot be tricked into merging statements", () => {
    fc.assert(
      fc.property(fc.array(benign, { minLength: 1, maxLength: 3 }), smuggled, fc.array(benign, { maxLength: 2 }), (before, bad, after) => {
        const sql = [...before, bad, ...after].join("; ");
        expect(codeOf(() => checkSql(sql))).toMatch(/^E_SQL/);
        expect(codeOf(() => checkSingle(before.join("; ") + "; SELECT 2"))).toBe("E_SQL");
      }),
    );
  });

  it("still treats a trigger body as one statement", () => {
    const statements = checkSql("CREATE TEMP TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET x = CASE WHEN new.y THEN 1 ELSE 2 END; INSERT INTO log VALUES (1); END; SELECT 1 AS end");
    expect(statements.map((s) => s.keyword)).toEqual(["CREATE", "SELECT"]);
  });
});

async function zipOf(files: Record<string, Uint8Array>): Promise<Uint8Array> {
  async function* entries() {
    for (const [name, data] of Object.entries(files)) yield { name, data };
  }
  return new Uint8Array(await new Response(zipStream(entries())).arrayBuffer());
}

describe("package ZIP reader (fuzz)", () => {
  const limits = { maxEntries: 50, maxBytes: 1 << 20 };
  const name = fc.stringMatching(/^[a-zA-Z0-9_.-]{1,12}(\/[a-zA-Z0-9_.-]{1,12}){0,2}$/);
  const files = fc.dictionary(name, fc.uint8Array({ maxLength: 300 }), { maxKeys: 8 });

  const rejectsCleanly = async (data: Uint8Array) => {
    try {
      await readZip(data, limits);
    } catch (error) {
      expect(error).toBeInstanceOf(RootstockError);
      expect((error as RootstockError).code).toBe("E_PACKAGE_INVALID");
    }
  };

  it("reads back what the export writer wrote", async () => {
    await fc.assert(
      fc.asyncProperty(files, async (input) => {
        const out = await readZip(await zipOf(input), limits);
        expect(Object.fromEntries(out)).toEqual(input);
      }),
      { numRuns: 200 },
    );
  });

  it("rejects arbitrary bytes with E_PACKAGE_INVALID", async () => {
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 400 }), rejectsCleanly), { numRuns: 500 });
  });

  it("survives corrupted archives", async () => {
    const mutations = fc.array(fc.tuple(fc.nat(), fc.integer({ min: 0, max: 255 })), { minLength: 1, maxLength: 6 });
    await fc.assert(
      fc.asyncProperty(files, mutations, fc.nat(), async (input, changes, cut) => {
        const data = await zipOf(input);
        for (const [at, value] of changes) data[at % data.length] = value;
        await rejectsCleanly(data);
        await rejectsCleanly(data.subarray(0, cut % (data.length + 1)));
      }),
      { numRuns: 300 },
    );
  });
});

describe("egress address check (fuzz)", () => {
  /** Ranges egress must never reach, as [first octet, second octet range, prefix]. */
  const privateV4 = fc
    .oneof(
      fc.tuple(fc.constant(0), fc.integer({ min: 0, max: 255 })),
      fc.tuple(fc.constant(10), fc.integer({ min: 0, max: 255 })),
      fc.tuple(fc.constant(127), fc.integer({ min: 0, max: 255 })),
      fc.tuple(fc.constant(100), fc.integer({ min: 64, max: 127 })),
      fc.tuple(fc.constant(169), fc.constant(254)),
      fc.tuple(fc.constant(172), fc.integer({ min: 16, max: 31 })),
      fc.tuple(fc.constant(192), fc.constant(168)),
      fc.tuple(fc.constant(192), fc.constant(0)),
      fc.tuple(fc.constant(198), fc.integer({ min: 18, max: 19 })),
      fc.tuple(fc.integer({ min: 224, max: 255 }), fc.integer({ min: 0, max: 255 })),
    )
    .chain(([a, b]) => fc.tuple(fc.constant(a), fc.constant(b), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })));

  const isPrivate = ([a, b]: number[]) =>
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b! >= 64 && b! < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! < 32) ||
    (a === 192 && (b === 168 || b === 0)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a! >= 224;
  const publicV4 = fc.tuple(...[0, 1, 2, 3].map(() => fc.integer({ min: 0, max: 255 }))).filter((q) => !isPrivate(q));

  const hex = (n: number) => n.toString(16);
  const hi = ([a, b]: number[]) => hex((a! << 8) | b!);
  const lo = ([, , c, d]: number[]) => hex((c! << 8) | d!);
  /** The many ways to write one IPv4 address in a URL host. */
  const spellings = (q: number[]) => {
    const n = ((q[0]! << 24) | (q[1]! << 16) | (q[2]! << 8) | q[3]!) >>> 0;
    return [
      q.join("."),
      q.join(".") + ".",
      String(n),
      "0x" + hex(n),
      q.map((x) => "0" + x.toString(8)).join("."),
      q.map((x) => "0x" + hex(x)).join("."),
      q[0] + "." + ((q[1]! << 16) | (q[2]! << 8) | q[3]!),
      q[0] + "." + q[1] + "." + ((q[2]! << 8) | q[3]!),
      "[::ffff:" + q.join(".") + "]",
      "[::ffff:" + hi(q) + ":" + lo(q) + "]",
      "[0:0:0:0:0:ffff:" + q.join(".") + "]",
      "[::ffff:0:" + q.join(".") + "]",
      "[64:ff9b::" + q.join(".") + "]",
      "[2002:" + hi(q) + ":" + lo(q) + "::1]",
    ];
  };
  const url = (scheme: string, host: string) => new URL(scheme + "://" + host + "/x");

  it("blocks private IPv4 addresses however they are written", () => {
    fc.assert(
      fc.property(privateV4, fc.constantFrom("http", "https"), (q, scheme) => {
        for (const host of spellings(q)) expect(isBlockedHost(url(scheme, host)), host).toBe(true);
        // IPv4-compatible ::a.b.c.d (deprecated, still blocked)
        expect(isBlockedHost(url(scheme, "[::" + q.join(".") + "]"))).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("lets public IPv4 addresses through in every spelling", () => {
    fc.assert(
      fc.property(publicV4, (q) => {
        for (const host of spellings(q)) expect(isBlockedHost(url("https", host)), host).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  it("blocks local names, also fully qualified and in any case", () => {
    const label = fc.stringMatching(/^[a-z0-9]{1,10}$/);
    const local = fc.tuple(label, fc.constantFrom("", ".localhost", ".local", ".internal", ".home.arpa")).map(([l, s]) => (s ? l + s : "localhost"));
    fc.assert(
      fc.property(local, fc.boolean(), fc.boolean(), (host, upper, dot) => {
        const h = (upper ? host.toUpperCase() : host) + (dot ? "." : "");
        expect(isBlockedHost(url("http", h)), h).toBe(true);
      }),
    );
  });

  it("blocks non-public IPv6 ranges", () => {
    const group = fc.integer({ min: 0, max: 0xffff }).map(hex);
    const prefix = fc.constantFrom("fc00", "fd12", "fe80", "febf", "ff02", "100:0:0:0", "2001:0", "2001:db8", "64:ff9b:1");
    fc.assert(
      fc.property(prefix, fc.array(group, { minLength: 1, maxLength: 3 }), (p, rest) => {
        const host = "[" + p + "::" + rest.join(":") + "]";
        expect(isBlockedHost(url("https", host)), host).toBe(true);
      }),
    );
  });

  it("never throws on arbitrary URLs", () => {
    fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: true }), (u) => {
        expect(typeof isBlockedHost(new URL(u))).toBe("boolean");
      }),
    );
  });
});
