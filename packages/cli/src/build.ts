/*
 * rootstock build: a source directory (rootstock.json, a worker entry, migrations) to a .rootstock package.
 *
 *   <dir>/rootstock.json
 *   <dir>/server/index.ts       the worker entry (or --entry); bundled with esbuild into the manifest's main
 *   <dir>/migrations/*.sql      for each sql resource, its migrations directory
 *
 * With source, the package also carries what it was built from under source/, and its manifest names it in provenance.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  DEFAULT_MAIN,
  DEFAULT_MIGRATIONS,
  MANIFEST_FILE,
  MIGRATION_PATTERN,
  PACKAGE_EXTENSION,
  SOURCE_DIR,
  packageDigest,
  sourceDigest,
  validateManifest,
  type RootstockManifest,
} from "@graftweb/rootstock-protocol";
import { CliError, type Issue } from "./report.js";
import { writeZip, type Files } from "./zip.js";

/** Files of the source directory that go under source/ with source, when they exist. */
const SOURCE_FILES = [MANIFEST_FILE, "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "tsconfig.json"];

/** provenance.builder of a package built with source. */
function builderName(): string {
  const { name, version } = createRequire(import.meta.url)("../package.json") as { name: string; version: string };
  return name + "@" + version;
}

/** Where the entry is looked for when --entry is not given, in order. */
export const ENTRY_CANDIDATES = ["server/index.ts", "server/index.js", "server/index.mjs", "src/worker.ts", "src/worker.js"];

export interface BuildOptions {
  /** The source directory. Default ".". */
  dir?: string;
  /** The worker entry, relative to dir. Default: the first of ENTRY_CANDIDATES that exists. */
  entry?: string;
  /** Output file. Default <dir>/.rootstock/<id>-<version>.rootstock. Nothing is written with write: false. */
  out?: string;
  write?: boolean;
  minify?: boolean;
  /** Append an inline source map to the bundle. Default true: stack traces in logs point at the source. */
  sourcemap?: boolean;
  /**
   * Put the app's source under source/ in the package (SOURCE_FILES, the migrations and the app's own files in the
   * bundle) and record its digest and the builder in the packaged manifest's provenance. Default false.
   */
  source?: boolean;
  /** With source, provenance.source.url: where the source is kept too, such as a repository at a commit. */
  sourceUrl?: string;
}

export interface BuildResult {
  manifest: RootstockManifest;
  files: Files;
  digest: string;
  zip: Uint8Array;
  /** The written file, if any. */
  out?: string;
  issues: Issue[];
  /** The app's own source files in the bundle, relative to dir (dependencies left out). */
  sources: string[];
}

export async function readManifest(dir: string): Promise<{ manifest: RootstockManifest; issues: Issue[] }> {
  const file = join(dir, MANIFEST_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    throw new CliError(missing ? "no " + MANIFEST_FILE + " in " + dir : MANIFEST_FILE + " is not valid JSON: " + (e as Error).message);
  }
  const r = validateManifest(raw);
  const issues: Issue[] = r.issues.map((i) => ({ severity: i.severity, where: MANIFEST_FILE + "#" + i.path, message: i.message }));
  if (!r.ok) throw new CliError(MANIFEST_FILE + " is invalid", issues, "See https://cdn.jsdelivr.net/npm/@graftweb/rootstock-protocol@0/schema/rootstock.v1.json");
  return { manifest: r.manifest, issues };
}

/** Migration directories of the manifest's sql resources, each ending in "/". */
export function migrationDirs(manifest: RootstockManifest): string[] {
  const dirs = new Set<string>();
  for (const r of Object.values(manifest.resources ?? {})) if (r.type === "sql" && r.readFrom === undefined) dirs.add(r.migrations || DEFAULT_MIGRATIONS);
  return [...dirs];
}

export function findEntry(dir: string, entry?: string): string {
  if (entry) {
    if (!existsSync(resolve(dir, entry))) throw new CliError("the entry " + entry + " does not exist");
    return entry;
  }
  const found = ENTRY_CANDIDATES.find((c) => existsSync(join(dir, c)));
  if (!found) throw new CliError("no worker entry found", [], "Create server/index.ts, or pass --entry <file>.");
  return found;
}

export async function bundle(dir: string, entry: string, manifest: RootstockManifest, opts: { minify?: boolean; sourcemap?: boolean } = {}): Promise<string> {
  return (await bundleWithSources(dir, entry, manifest, opts)).code;
}

/** The bundle, and the app's own source files in it (relative to dir; dependencies left out). */
async function bundleWithSources(dir: string, entry: string, manifest: RootstockManifest, opts: { minify?: boolean; sourcemap?: boolean }): Promise<{ code: string; sources: string[] }> {
  const esbuild = await import("esbuild");
  const nodejs = manifest.compat?.includes("nodejs") ?? false;
  try {
    const r = await esbuild.build({
      absWorkingDir: resolve(dir),
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: "esm",
      platform: nodejs ? "node" : "neutral",
      target: "es2022",
      conditions: ["workerd", "worker", "browser"],
      mainFields: ["module", "main"],
      external: ["cloudflare:*", ...(nodejs ? ["node:*"] : [])],
      minify: opts.minify ?? false,
      sourcemap: opts.sourcemap === false ? false : "inline",
      logLevel: "silent",
      legalComments: "none",
      metafile: true,
    });
    const sources = Object.keys(r.metafile.inputs).filter((f) => !/(^|\/)node_modules\//.test(f) && !f.includes(":"));
    return { code: r.outputFiles[0]!.text, sources };
  } catch (e) {
    const errors = (e as { errors?: { text: string; location?: { file: string; line: number; column: number } | null }[] }).errors ?? [];
    if (!errors.length) throw e;
    throw new CliError(
      "the worker does not build",
      errors.map((m) => ({ severity: "error", where: m.location ? m.location.file + ":" + m.location.line + ":" + m.location.column : entry, message: m.text })),
      nodejs ? undefined : "Node built-ins need \"compat\": [\"nodejs\"] in rootstock.json.",
    );
  }
}

/** The migrations of a source directory as package files, with warnings for files that are not migrations. */
export async function readMigrations(dir: string, manifest: RootstockManifest): Promise<{ files: Files; issues: Issue[] }> {
  const files: Files = new Map();
  const issues: Issue[] = [];
  for (const d of migrationDirs(manifest)) {
    const abs = join(dir, d);
    if (!existsSync(abs)) continue;
    for (const ent of await readdir(abs, { withFileTypes: true })) {
      const path = d + ent.name;
      if (ent.isFile() && MIGRATION_PATTERN.test(ent.name)) files.set(path, await readFile(join(abs, ent.name)));
      else if (ent.name.endsWith(".sql") || ent.isDirectory()) issues.push({ severity: "warning", where: path, message: "is not packaged: migrations are " + d + "NNNN_<name>.sql" });
    }
  }
  return { files, issues };
}

export async function build(opts: BuildOptions = {}): Promise<BuildResult> {
  const dir = resolve(opts.dir ?? ".");
  if (opts.sourceUrl !== undefined && !opts.source) throw new CliError("a source URL needs the source in the package (--source)");
  const { manifest, issues } = await readManifest(dir);
  const entry = findEntry(dir, opts.entry);
  const { code, sources } = await bundleWithSources(dir, entry, manifest, opts);
  const files: Files = new Map();
  let manifestFile: Uint8Array = await readFile(join(dir, MANIFEST_FILE));
  files.set(manifest.main ?? DEFAULT_MAIN, new TextEncoder().encode(code));
  const migrations = await readMigrations(dir, manifest);
  issues.push(...migrations.issues);
  for (const [p, c] of migrations.files) files.set(p, c);
  let packaged = manifest;
  if (opts.source) {
    const source: Files = new Map();
    for (const f of SOURCE_FILES) if (existsSync(join(dir, f))) source.set(SOURCE_DIR + f, await readFile(join(dir, f)));
    for (const [p, c] of migrations.files) source.set(SOURCE_DIR + p, c);
    for (const f of sources) {
      if (f.startsWith("../")) issues.push({ severity: "warning", where: f, message: "is outside " + dir + ", so not in the package's source" });
      else source.set(SOURCE_DIR + f, await readFile(join(dir, f)));
    }
    for (const [p, c] of source) files.set(p, c);
    const provenance = manifest.provenance ?? {};
    const url = opts.sourceUrl ?? provenance.source?.url;
    packaged = { ...manifest, provenance: { ...provenance, source: { digest: (await sourceDigest(source))!, ...(url ? { url } : {}) }, builder: provenance.builder ?? builderName() } };
    const r = validateManifest(packaged);
    if (!r.ok) throw new CliError("the provenance is invalid", r.issues.map((i) => ({ severity: i.severity, where: MANIFEST_FILE + "#" + i.path, message: i.message })));
    manifestFile = new TextEncoder().encode(JSON.stringify(packaged, null, 2) + "\n");
  }
  files.set(MANIFEST_FILE, manifestFile);
  const digest = await packageDigest(files);
  const zip = writeZip(files);
  const result: BuildResult = { manifest: packaged, files, digest, zip, issues, sources };
  if (opts.write !== false) {
    const out = resolve(opts.out ?? join(dir, ".rootstock", manifest.id + "-" + manifest.version + PACKAGE_EXTENSION));
    await mkdir(join(out, ".."), { recursive: true });
    await writeFile(out, zip);
    result.out = relative(process.cwd(), out) || out;
  }
  return result;
}
