import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { packageDigest } from "@graftweb/rootstock-protocol";
import { build, check, compareMigrations, lintMigration, readZip, writeZip } from "../src/index.js";

async function project(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rootstock-cli-"));
  for (const [p, c] of Object.entries(files)) {
    await mkdir(join(dir, p, ".."), { recursive: true });
    await writeFile(join(dir, p), c);
  }
  return dir;
}

const manifest = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ rootstock: 1, id: "com.example.notes", version: "0.1.0", compatibilityDate: "2026-12-01", resources: { DB: { type: "sql" } }, ...extra });

const base = {
  "rootstock.json": manifest(),
  "server/index.ts": 'import { greet } from "./greet";\nexport default { fetch: () => new Response(greet("x")) };\n',
  "server/greet.ts": "export const greet = (n: string): string => 'hello ' + n;\n",
  "migrations/0001_init.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);\n",
};

describe("build", () => {
  it("bundles the worker, packs migrations and computes the digest", async () => {
    const dir = await project(base);
    const r = await build({ dir });
    expect([...r.files.keys()].sort()).toEqual(["migrations/0001_init.sql", "rootstock.json", "worker/index.js"]);
    const code = new TextDecoder().decode(r.files.get("worker/index.js"));
    expect(code).toContain("hello ");
    expect(code).not.toContain("import ");
    expect(r.out).toMatch(/com\.example\.notes-0\.1\.0\.rootstock$/);
    const zip = new Uint8Array(await readFile(join(dir, ".rootstock", "com.example.notes-0.1.0.rootstock")));
    const back = readZip(zip);
    expect(await packageDigest(back)).toBe(r.digest);
    // reproducible
    expect((await build({ dir, write: false })).zip).toEqual(r.zip);
  });

  it("reports an invalid manifest and build errors", async () => {
    await expect(build({ dir: await project({ ...base, "rootstock.json": manifest({ version: "x" }) }) })).rejects.toMatchObject({
      issues: [expect.objectContaining({ where: "rootstock.json#/version" })],
    });
    await expect(build({ dir: await project({ ...base, "server/index.ts": "import x from './missing';\nexport default x;\n" }) })).rejects.toMatchObject({
      message: "the worker does not build",
    });
    await expect(build({ dir: await project({ "rootstock.json": manifest() }) })).rejects.toMatchObject({ message: "no worker entry found" });
  });

  it("warns about files in the migrations directory that are not migrations", async () => {
    const r = await build({ dir: await project({ ...base, "migrations/init.sql": "" }), write: false });
    expect(r.issues).toEqual([expect.objectContaining({ severity: "warning", where: "migrations/init.sql" })]);
    expect(r.files.has("migrations/init.sql")).toBe(false);
  });
});

describe("check", () => {
  it("lints breaking statements, ignoring comments and strings", () => {
    const issues = lintMigration(
      "m.sql",
      "-- DROP TABLE a;\nINSERT INTO t VALUES ('DROP TABLE x');\nALTER TABLE t DROP COLUMN c;\nALTER TABLE t RENAME TO u;\nBEGIN;\nCREATE INDEX i ON t(x);\nCOMMIT;\n",
    );
    expect(issues.map((i) => i.severity + " " + i.where)).toEqual(["warning m.sql:3", "warning m.sql:4", "error m.sql:5", "error m.sql:7"]);
  });

  it("passes a clean project and fails on edited history", async () => {
    const dir = await project(base);
    const ok = await check({ dir });
    expect(ok.issues).toEqual([]);
    const old = await build({ dir });
    const edited = await project({ ...base, "migrations/0001_init.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY);\n", "migrations/0002_tags.sql": "CREATE TABLE tags (n TEXT);\n" });
    const r = await check({ dir: edited, against: old.out! });
    expect(r.issues).toEqual([expect.objectContaining({ severity: "error", where: "migrations/0001_init.sql" })]);
    const added = await project({ ...base, "migrations/0002_tags.sql": "CREATE TABLE tags (n TEXT);\n" });
    expect((await check({ dir: added, against: dir })).issues).toEqual([]);
  });

  it("rejects a migration numbered before applied ones", () => {
    const m = JSON.parse(manifest());
    const enc = (s: string) => new TextEncoder().encode(s);
    const before = { manifest: m, files: new Map([["migrations/0002_b.sql", enc("b")]]) };
    const after = { manifest: m, files: new Map([["migrations/0001_a.sql", enc("a")], ["migrations/0002_b.sql", enc("b")]]) };
    expect(compareMigrations(before, after).map((i) => i.where)).toEqual(["migrations/0001_a.sql"]);
  });
});

describe("zip", () => {
  it("round-trips nested paths", () => {
    const files = new Map([["a/b/c.txt", new TextEncoder().encode("x")], ["d", new Uint8Array([1, 2])]]);
    expect(readZip(writeZip(files))).toEqual(files);
  });
});
