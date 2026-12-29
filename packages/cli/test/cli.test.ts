import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { packageDigest, sourceDigest } from "@graftweb/rootstock-protocol";
import { build, check, compareMigrations, generateTypes, lintMigration, readZip, scanSource, writeTypes, writeZip } from "../src/index.js";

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

  it("packs the source under source/ and names it in provenance", async () => {
    const root = await project({
      "shared/name.ts": "export const name = 'x';\n",
      "app/package.json": "{}\n",
      "app/rootstock.json": manifest(),
      "app/server/index.ts": 'import { greet } from "./greet";\nimport { name } from "../../shared/name";\nexport default { fetch: () => new Response(greet(name)) };\n',
      "app/server/greet.ts": base["server/greet.ts"],
      "app/server/unused.ts": "export {};\n",
      "app/migrations/0001_init.sql": base["migrations/0001_init.sql"],
    });
    const dir = join(root, "app");
    const r = await build({ dir, write: false, source: true, sourceUrl: "https://git.example.com/notes@1a2b" });
    expect([...r.files.keys()].filter((p) => p.startsWith("source/")).sort()).toEqual([
      "source/migrations/0001_init.sql",
      "source/package.json",
      "source/rootstock.json",
      "source/server/greet.ts",
      "source/server/index.ts",
    ]);
    expect(r.issues).toEqual([expect.objectContaining({ severity: "warning", where: "../shared/name.ts" })]);
    expect(new TextDecoder().decode(r.files.get("source/rootstock.json"))).toBe(manifest());
    const packaged = JSON.parse(new TextDecoder().decode(r.files.get("rootstock.json")));
    expect(packaged.provenance).toEqual({ source: { digest: await sourceDigest(r.files), url: "https://git.example.com/notes@1a2b" }, builder: expect.stringMatching(/^@graftweb\/rootstock-cli@/) });
    expect(r.manifest.provenance).toEqual(packaged.provenance);
    expect(await packageDigest(r.files)).toBe(r.digest);
    // Without source, nothing changes.
    const plain = await build({ dir, write: false });
    expect([...plain.files.keys()].some((p) => p.startsWith("source/"))).toBe(false);
    expect(new TextDecoder().decode(plain.files.get("rootstock.json"))).toBe(manifest());
    await expect(build({ dir, write: false, sourceUrl: "https://git.example.com/notes" })).rejects.toThrow(/--source/);
    await expect(build({ dir, write: false, source: true, sourceUrl: "git@example.com:notes" })).rejects.toMatchObject({ issues: [expect.objectContaining({ where: "rootstock.json#/provenance/source/url" })] });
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

  it("checks env names and scopes against the manifest", () => {
    const m = { ...JSON.parse(manifest({ secrets: [{ name: "API_KEY" }], vars: { MODE: "x" }, auth: { scopes: { "notes.read": {} } } })) };
    const code = [
      "export default { async fetch(req, env, ctx) {",
      "  await env.DB.prepare('x').run(); env.RS.app('a'); env.API_KEY; env['MODE'];",
      "  // env.COMMENTED is ignored, and so is /* env.BLOCK */",
      "  const q = env.QUEUE; env?.QUEUE; env[\"KV\"];",
      "  requireScope(ctx, \"notes.read\", \"notes.write\"); hasScope(ctx.principal, '*'); hasScope(ctx, 'admin');",
      "  requireScope(ctx, dynamic);",
      "} };",
    ].join("\n");
    expect(scanSource("server/index.ts", code, m)).toEqual([
      { severity: "warning", where: "server/index.ts:4", message: expect.stringMatching(/^env\.QUEUE is not a resource, secret or var/) },
      { severity: "warning", where: "server/index.ts:4", message: expect.stringMatching(/^env\.KV /) },
      { severity: "error", where: "server/index.ts:5", message: expect.stringMatching(/^requireScope\("notes\.write"\): the scope is not declared/) },
      { severity: "error", where: "server/index.ts:5", message: expect.stringMatching(/^hasScope\("admin"\)/) },
    ]);
  });

  it("scans the app's own sources, not its dependencies", async () => {
    const dir = await project({
      ...base,
      "server/index.ts": 'import { greet } from "./greet";\nimport { dep } from "dep";\nexport default { fetch: (r: Request, env: Record<string, string>) => new Response(greet(env.NAME) + dep) };\n',
      "node_modules/dep/package.json": JSON.stringify({ name: "dep", main: "index.js" }),
      "node_modules/dep/index.js": "export const dep = (globalThis.env || {}).OTHER;\n",
    });
    const r = await check({ dir });
    expect(r.issues).toEqual([expect.objectContaining({ severity: "warning", where: "server/index.ts:3", message: expect.stringContaining("env.NAME") })]);
  });

  it("rejects a migration numbered before applied ones", () => {
    const m = JSON.parse(manifest());
    const enc = (s: string) => new TextEncoder().encode(s);
    const before = { manifest: m, files: new Map([["migrations/0002_b.sql", enc("b")]]) };
    const after = { manifest: m, files: new Map([["migrations/0001_a.sql", enc("a")], ["migrations/0002_b.sql", enc("b")]]) };
    expect(compareMigrations(before, after).map((i) => i.where)).toEqual(["migrations/0001_a.sql"]);
  });
});

describe("types", () => {
  it("declares resources, secrets and vars", () => {
    const text = generateTypes({
      ...JSON.parse(manifest()),
      resources: {
        DB: { type: "sql" },
        CFG: { type: "kv", shared: "acme/cfg", access: "r" },
        JOBS: { type: "queue" },
        ORDERS: { type: "sql", readFrom: { app: "com.acme.orders", binding: "DB" } },
      },
      secrets: [{ name: "MAIL_KEY", required: true, reason: "a */ b" }, { name: "OPTIONAL" }],
      vars: { MODE: "prod" },
    });
    expect(text).toContain('import type { KvStore, Queue, SqlDatabase } from "@graftweb/rootstock";');
    expect(text).toContain("  DB: SqlDatabase;\n");
    expect(text).toContain('  /** shared kv "acme/cfg" (r) */\n  CFG: KvStore;');
    expect(text).toContain("  /** sql, read-only: DB of com.acme.orders */\n  ORDERS: SqlDatabase;");
    expect(text).toContain("  /** Required secret: a *\\/ b */\n  MAIL_KEY: string;");
    expect(text).toContain("  OPTIONAL?: string;");
    expect(text).toContain("  MODE: string;");
    expect(generateTypes({ ...JSON.parse(manifest()), resources: {} })).not.toContain("import");
  });

  it("writes the file only when it changes", async () => {
    const dir = await project(base);
    expect((await writeTypes({ dir })).changed).toBe(true);
    expect((await writeTypes({ dir })).changed).toBe(false);
    expect(await readFile(join(dir, "rootstock-env.d.ts"), "utf8")).toContain("export interface Env {");
  });
});

describe("zip", () => {
  it("round-trips nested paths", () => {
    const files = new Map([["a/b/c.txt", new TextEncoder().encode("x")], ["d", new Uint8Array([1, 2])]]);
    expect(readZip(writeZip(files))).toEqual(files);
  });
});
