import { describe, expect, it } from "vitest";
import { contentId, contentPath, newContentRef } from "../src/infra/content.js";
import { nextRun, parseCron } from "../src/infra/cron.js";
import { fingerprint, openSecret, sealSecret } from "../src/infra/crypto.js";
import { parseQuota } from "../src/infra/names.js";
import { BINDINGS_SHIM_SOURCE } from "../src/infra/shim.js";
import { checkSingle, checkSql, executable } from "../src/infra/sql-guard.js";
import { crc32, zipStream } from "../src/infra/zip.js";

const code = (fn: () => unknown) => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

describe("blob content references", () => {
  it("puts new contents under the tenant's prefix and keeps reading references without one", () => {
    const ref = newContentRef("acme");
    expect(ref).toMatch(/^acme\/[0-9a-f]{32}$/);
    const id = ref.slice("acme/".length);
    expect(contentId(ref)).toBe(id);
    expect(contentPath(ref)).toBe(`c/acme/${id.slice(0, 2)}/${id}`);
    const legacy = "0123456789abcdef0123456789abcdef";
    expect(contentId(legacy)).toBe(legacy);
    expect(contentPath(legacy)).toBe("c/01/" + legacy);
    for (const bad of ["../" + legacy, "Acme/" + legacy, "acme/" + legacy + "0", "a/b/" + legacy, ""]) expect(code(() => contentPath(bad))).toBe("E_INTERNAL");
  });
});

describe("SQL guard", () => {
  it("cuts trailing comments off for exec", () => {
    expect(executable("CREATE TABLE t (x); -- done\n/* more */\n")).toBe("CREATE TABLE t (x);");
    expect(executable("SELECT '-- not a comment' -- one\n")).toBe("SELECT '-- not a comment'");
    expect(executable('SELECT "a/*b" /* c */')).toBe('SELECT "a/*b"');
    expect(executable("-- only\n/* comments */  ")).toBe("");
  });

  it("classifies reads and writes", () => {
    expect(checkSingle("SELECT * FROM t")).toEqual({ keyword: "SELECT", writes: false });
    expect(checkSingle("WITH x AS (SELECT 1) SELECT * FROM x").writes).toBe(false);
    expect(checkSingle("WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x").writes).toBe(true);
    expect(checkSingle("insert into t values (1)").writes).toBe(true);
    expect(checkSingle("PRAGMA table_info(t)").writes).toBe(false);
  });

  it("refuses transactions, attachments, platform names and unsafe pragmas", () => {
    for (const sql of ["BEGIN", "begin transaction", "COMMIT", "END", "ROLLBACK", "SAVEPOINT a", "RELEASE a"]) {
      expect(code(() => checkSql(sql))).toBe("E_SQL_TX_UNSUPPORTED");
    }
    expect(code(() => checkSql("SELECT 1; BEGIN"))).toBe("E_SQL_TX_UNSUPPORTED");
    expect(code(() => checkSql("ATTACH 'x' AS y"))).toBe("E_SQL");
    expect(code(() => checkSql("VACUUM"))).toBe("E_SQL");
    expect(code(() => checkSql("SELECT * FROM _rootstock_x"))).toBe("E_SQL");
    expect(code(() => checkSql('SELECT * FROM "_cf_KV"'))).toBe("E_SQL");
    expect(code(() => checkSql("PRAGMA writable_schema = 1"))).toBe("E_SQL");
    expect(code(() => checkSql("PRAGMA foreign_keys = OFF"))).toBe("E_SQL");
    expect(code(() => checkSql("PRAGMA defer_foreign_keys = ON"))).toBeUndefined();
  });

  it("ignores keywords in strings and comments, and keeps trigger bodies whole", () => {
    expect(checkSql("SELECT 'BEGIN; ATTACH _rootstock_' -- BEGIN\n; /* COMMIT; */ SELECT 2")).toHaveLength(2);
    const trigger = "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET n = n + 1; UPDATE c SET m = CASE WHEN 1 THEN 2 END; END; SELECT 1";
    expect(checkSql(trigger).map((s) => s.keyword)).toEqual(["CREATE", "SELECT"]);
    expect(code(() => checkSingle("SELECT 1; SELECT 2"))).toBe("E_SQL");
    expect(code(() => checkSingle("-- nothing"))).toBe("E_SQL");
    expect(code(() => checkSql("SELECT 'open"))).toBe("E_SQL");
  });
});

describe("cron", () => {
  const at = (iso: string) => Date.parse(iso);
  const next = (cron: string, tz: string, after: string) => {
    const t = nextRun(parseCron(cron), tz, at(after));
    return t === undefined ? undefined : new Date(t).toISOString();
  };

  it("parses fields, names, ranges and steps", () => {
    const c = parseCron("*/15 9-17 * jan,jul mon-fri");
    expect(c.minutes).toEqual([0, 15, 30, 45]);
    expect(c.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...c.months].sort((a, b) => a - b)).toEqual([1, 7]);
    expect([...c.weekdays].sort()).toEqual([1, 2, 3, 4, 5]);
    expect([...parseCron("0 0 * * 7").weekdays]).toEqual([0]);
    expect(parseCron("@hourly").minutes).toEqual([0]);
    for (const bad of ["* * * *", "60 * * * *", "* * 0 * *", "*/0 * * * *", "a * * * *"]) {
      expect(code(() => parseCron(bad))).toBe("E_MANIFEST_INVALID");
    }
  });

  it("finds the next run in UTC and in a time zone", () => {
    expect(next("* * * * *", "UTC", "2026-03-01T10:00:30Z")).toBe("2026-03-01T10:01:00.000Z");
    expect(next("0 2 * * *", "UTC", "2026-03-01T02:00:00Z")).toBe("2026-03-02T02:00:00.000Z");
    expect(next("0 2 * * *", "Asia/Shanghai", "2026-03-01T00:00:00Z")).toBe("2026-03-01T18:00:00.000Z");
    expect(next("30 9 * * mon", "UTC", "2026-12-25T00:00:00Z")).toBe("2026-12-28T09:30:00.000Z");
    expect(next("0 0 29 2 *", "UTC", "2026-03-01T00:00:00Z")).toBe("2028-02-29T00:00:00.000Z");
    expect(next("0 0 31 2 *", "UTC", "2026-01-01T00:00:00Z")).toBeUndefined();
  });

  it("matches either day field when both are restricted", () => {
    expect(next("0 0 13 * fri", "UTC", "2026-01-01T00:00:00Z")).toBe("2026-01-02T00:00:00.000Z");
  });

  it("skips wall times that do not exist and runs repeated ones once", () => {
    // 2026-03-08 02:30 does not exist in New York; 2026-11-01 01:30 happens twice.
    expect(next("30 2 * * *", "America/New_York", "2026-03-07T12:00:00Z")).toBe("2026-03-09T06:30:00.000Z");
    expect(next("30 1 * * *", "America/New_York", "2026-10-31T12:00:00Z")).toBe("2026-11-01T05:30:00.000Z");
    expect(next("30 1 * * *", "America/New_York", "2026-11-01T05:30:00Z")).toBe("2026-11-02T06:30:00.000Z");
  });
});

describe("secrets", () => {
  const kek = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

  it("round-trips and binds a value to its tenant, app and name", async () => {
    const sealed = await sealSecret(kek, "t1", "com.a", "KEY", "value");
    expect(await openSecret(kek, "t1", "com.a", "KEY", sealed)).toBe("value");
    await expect(openSecret(kek, "t1", "com.a", "OTHER", sealed)).rejects.toMatchObject({ code: "E_INTERNAL" });
    await expect(openSecret(kek, "t2", "com.a", "KEY", sealed)).rejects.toMatchObject({ code: "E_INTERNAL" });
  });

  it("fingerprints per tenant without revealing the value", async () => {
    const a = await fingerprint(kek, "t1", "value");
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(await fingerprint(kek, "t1", "value")).toBe(a);
    expect(await fingerprint(kek, "t2", "value")).not.toBe(a);
  });

  it("refuses a key that is not 32 bytes", async () => {
    await expect(sealSecret(btoa("short"), "t", "a", "K", "v")).rejects.toMatchObject({ code: "E_INTERNAL" });
  });
});

describe("zip", () => {
  it("computes CRC-32", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("writes entries a ZIP reader can list", async () => {
    async function* entries() {
      yield { name: "a.txt", data: "hello" };
      yield {
        name: "dir/b.bin",
        data: (async function* () {
          yield new Uint8Array([1, 2]);
          yield new Uint8Array([3]);
        })(),
      };
    }
    const bytes = new Uint8Array(await new Response(zipStream(entries(), new Date("2026-01-02T03:04:06Z"))).arrayBuffer());
    const view = new DataView(bytes.buffer);
    const end = bytes.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    expect(view.getUint16(end + 10, true)).toBe(2);
    let at = view.getUint32(end + 16, true);
    const found: { name: string; size: number; crc: number; data: number[] }[] = [];
    for (let i = 0; i < 2; i++) {
      expect(view.getUint32(at, true)).toBe(0x02014b50);
      const crc = view.getUint32(at + 16, true);
      const size = view.getUint32(at + 24, true);
      const nameLength = view.getUint16(at + 28, true);
      const offset = view.getUint32(at + 42, true);
      const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
      const dataStart = offset + 30 + view.getUint16(offset + 26, true);
      found.push({ name, size, crc, data: [...bytes.subarray(dataStart, dataStart + size)] });
      at += 46 + nameLength;
    }
    expect(found.map((f) => [f.name, f.size])).toEqual([["a.txt", 5], ["dir/b.bin", 3]]);
    expect(found[1]!.data).toEqual([1, 2, 3]);
    expect(found[0]!.crc).toBe(crc32(new TextEncoder().encode("hello")));
  });
});

describe("bindings shim", () => {
  async function load() {
    return (await import("data:text/javascript;base64," + btoa(unescape(encodeURIComponent(BINDINGS_SHIM_SOURCE))))) as {
      wrapEnv(env: Record<string, unknown>): Record<string, any>;
    };
  }

  it("wraps only known bindings, once", async () => {
    const { wrapEnv } = await load();
    const calls: unknown[] = [];
    const stub = { query: async (q: unknown) => (calls.push(q), { ok: true, value: { results: [] } }) };
    const env = { DB: stub, OTHER: stub, MODE: "x", __rootstock_bindings: { DB: "sql" } };
    const wrapped = wrapEnv(env);
    expect(wrapEnv(wrapped)).toBe(wrapped);
    expect(wrapped.OTHER).toBe(stub);
    expect(wrapped.MODE).toBe("x");
    await wrapped.DB.prepare("SELECT ?").bind(true, new Uint8Array([1])).all();
    expect(calls).toEqual([{ sql: "SELECT ?", params: [1, new Uint8Array([1]).buffer], mode: "all" }]);
  });

  it("turns error results into RootstockError", async () => {
    const { wrapEnv } = await load();
    const env = wrapEnv({
      KV: { get: async () => ({ ok: false, error: { code: "E_FORBIDDEN", message: "no", hint: "h" } }) },
      __rootstock_bindings: { KV: "kv" },
    });
    await expect(env.KV.get("k")).rejects.toMatchObject({ name: "RootstockError", code: "E_FORBIDDEN", hint: "h" });
  });

  it("decodes KV values by type", async () => {
    const { wrapEnv } = await load();
    const value = new TextEncoder().encode('{"a":1}').buffer;
    const env = wrapEnv({ KV: { get: async () => ({ ok: true, value: { value, metadata: { m: 1 } } }) }, __rootstock_bindings: { KV: "kv" } });
    expect(await env.KV.get("k")).toBe('{"a":1}');
    expect(await env.KV.get("k", "json")).toEqual({ a: 1 });
    expect(await env.KV.getWithMetadata("k", "json")).toEqual({ value: { a: 1 }, metadata: { m: 1 } });
    await expect(env.KV.get("k", "stream")).rejects.toMatchObject({ code: "E_INVALID_REQUEST" });
  });
});

describe("quota", () => {
  it("reads bytes, decimal and binary units", () => {
    expect(parseQuota(1024)).toBe(1024);
    expect(parseQuota("1024")).toBe(1024);
    expect(parseQuota("200MB")).toBe(200_000_000);
    expect(parseQuota("64MiB")).toBe(64 * 1024 * 1024);
    expect(parseQuota("1.5 k")).toBe(1500);
    expect(parseQuota("2Gi")).toBe(2 * 1024 ** 3);
    expect(code(() => parseQuota("lots"))).toBe("E_MANIFEST_INVALID");
    expect(code(() => parseQuota(-1))).toBe("E_MANIFEST_INVALID");
  });
});
