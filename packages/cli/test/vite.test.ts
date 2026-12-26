import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import graft from "@graftweb/vite-plugin";
import { build as viteBuild, createLogger } from "vite";
import { describe, expect, it } from "vitest";
import { readZip } from "../src/index.js";
import rootstock from "../src/vite.js";

async function project(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rootstock-vite-"));
  for (const [p, c] of Object.entries(files)) {
    await mkdir(join(dir, p, ".."), { recursive: true });
    await writeFile(join(dir, p), c);
  }
  return dir;
}

const app = (graftVersion = "0.1.0") => ({
  "graft.json": JSON.stringify({ graft: 1, id: "com.example.notes", version: graftVersion, uses: { methods: ["rootstock.fetch"] } }),
  "index.html": '<!doctype html><meta charset="utf-8"><title>Notes</title><script type="module" src="/main.js"></script>\n',
  "main.js": "document.title = 'notes';\n",
  "rootstock.json": JSON.stringify({ rootstock: 1, id: "com.example.notes", version: "0.1.0", compatibilityDate: "2026-12-01", resources: { DB: { type: "sql" } } }),
  "server/index.ts": "export default { fetch: () => new Response('hello') };\n",
  "migrations/0001_init.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY);\n",
});

function logger() {
  const warnings: string[] = [];
  const l = createLogger("silent");
  l.warn = (msg) => void warnings.push(msg);
  return { l, warnings };
}

describe("vite plugin", () => {
  it("builds the .graft and the .rootstock side by side", async () => {
    const root = await project(app());
    const { l, warnings } = logger();
    await viteBuild({ root, logLevel: "silent", customLogger: l, plugins: [graft(), rootstock()] });
    expect(existsSync(join(root, "com.example.notes-0.1.0.graft"))).toBe(true);
    const files = readZip(new Uint8Array(await readFile(join(root, "com.example.notes-0.1.0.rootstock"))));
    expect([...files.keys()].sort()).toEqual(["migrations/0001_init.sql", "rootstock.json", "worker/index.js"]);
    expect(new TextDecoder().decode(files.get("worker/index.js"))).toContain("hello");
    // The front end does not carry the backend.
    expect(existsSync(join(root, "dist", "rootstock.json"))).toBe(false);
    expect(warnings).toEqual([]);
  }, 60_000);

  it("warns when graft.json and rootstock.json disagree, and takes out and dir", async () => {
    const { "rootstock.json": manifest, "server/index.ts": worker, "migrations/0001_init.sql": migration, ...front } = app("0.2.0");
    const root = await project({ ...front, "backend/rootstock.json": manifest, "backend/server/index.ts": worker, "backend/migrations/0001_init.sql": migration });
    const { l, warnings } = logger();
    await viteBuild({ root, logLevel: "silent", customLogger: l, plugins: [graft(), rootstock({ dir: "backend", out: "out/backend.rootstock" })] });
    expect(existsSync(join(root, "out", "backend.rootstock"))).toBe(true);
    expect(warnings.join("\n")).toContain("graft.json is com.example.notes@0.2.0 and rootstock.json com.example.notes@0.1.0");
  }, 60_000);

  it("fails the build when the backend does not build", async () => {
    const root = await project({ ...app(), "rootstock.json": "{" });
    await expect(viteBuild({ root, logLevel: "silent", plugins: [graft(), rootstock()] })).rejects.toThrow(/rootstock.json is not valid JSON/);
  }, 60_000);
});
