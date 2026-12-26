/*
 * rootstock check: the manifest, the worker build, the worker's use of env and scopes, and the migrations,
 * without writing anything. With --against (the package or source directory of the active deployment, or the
 * active deployment itself, downloaded), applied migrations must be unchanged.
 */
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { MANIFEST_FILE, listMigrations, validateManifest, type RootstockManifest } from "@graftweb/rootstock-protocol";
import { build, migrationDirs, readManifest, readMigrations } from "./build.js";
import { CliError, type Issue } from "./report.js";
import { readZip, type Files } from "./zip.js";

/** Remove comments and string literals, keeping line breaks so that line numbers stay right. */
function stripSql(sql: string): string {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]/g, (m) =>
    m.startsWith("--") || m.startsWith("/*") ? m.replace(/[^\n]/g, " ") : m[0] === "'" ? "''" : '"x"',
  );
}

const RULES: { re: RegExp; message: string }[] = [
  { re: /\bDROP\s+TABLE\b/gi, message: "DROP TABLE breaks the previous version while both run; drop it in a later release, after no deployed version uses it" },
  { re: /\bDROP\s+VIEW\b/gi, message: "DROP VIEW breaks the previous version while both run; drop it in a later release" },
  { re: /\bDROP\s+COLUMN\b/gi, message: "DROP COLUMN breaks the previous version while both run; stop using the column first, drop it in a later release" },
  { re: /\bRENAME\s+COLUMN\b/gi, message: "RENAME COLUMN breaks the previous version while both run; add the new column, copy, and drop the old one later" },
  { re: /\bRENAME\s+TO\b/gi, message: "renaming a table breaks the previous version while both run; create the new table, copy, and drop the old one later" },
  { re: /\b(BEGIN(\s+(DEFERRED|IMMEDIATE|EXCLUSIVE))?(\s+TRANSACTION)?|COMMIT|END\s+TRANSACTION|ROLLBACK|SAVEPOINT|RELEASE)\s*;/gi, message: "each migration already runs as one atomic batch; remove transaction statements" },
];

/** Warnings for statements that break the previous version during a switch (expand/contract). */
export function lintMigration(path: string, sql: string): Issue[] {
  const text = stripSql(sql);
  const issues: Issue[] = [];
  for (const rule of RULES) {
    for (const m of text.matchAll(rule.re)) {
      const line = text.slice(0, m.index).split("\n").length;
      const severity = rule.message.startsWith("each migration") ? "error" : "warning";
      issues.push({ severity, where: path + ":" + line, message: rule.message });
    }
  }
  if (!text.trim()) issues.push({ severity: "warning", where: path, message: "is empty" });
  return issues;
}

/** Remove comments, keeping line breaks so that line numbers stay right. Strings stay: scopes are string literals. */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`\\])\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));
}

const ENV_MEMBER = /\benv\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)|\benv\s*\[\s*(["'`])([^"'`\n]+)\2\s*\]/g;
const SCOPE_CALL = /\b(requireScope|hasScope)\s*\(([^()]*)\)/g;
const STRING = /(["'`])([^"'`\n]*)\1/g;

/**
 * What the worker's own source uses against what rootstock.json declares: env.X for a name that is not a
 * resource, secret or var (it would be undefined), and requireScope/hasScope with a scope the app does not
 * declare (no caller could ever have it). Only literal names are seen.
 */
export function scanSource(path: string, code: string, manifest: RootstockManifest): Issue[] {
  const text = stripComments(code);
  const declared = new Set(["RS", ...Object.keys(manifest.resources ?? {}), ...(manifest.secrets ?? []).map((s) => s.name), ...Object.keys(manifest.vars ?? {})]);
  const scopes = new Set(Object.keys(manifest.auth?.scopes ?? {}));
  const issues: Issue[] = [];
  const line = (index: number) => path + ":" + text.slice(0, index).split("\n").length;
  const seen = new Set<string>();
  for (const m of text.matchAll(ENV_MEMBER)) {
    const name = m[1] ?? m[3]!;
    if (declared.has(name) || seen.has(name)) continue;
    seen.add(name);
    issues.push({ severity: "warning", where: line(m.index), message: "env." + name + " is not a resource, secret or var in " + MANIFEST_FILE + "; it is undefined at run time" });
  }
  for (const m of text.matchAll(SCOPE_CALL)) {
    for (const s of m[2]!.matchAll(STRING)) {
      const scope = s[2]!;
      if (scope === "*" || scopes.has(scope)) continue;
      issues.push({ severity: "error", where: line(m.index), message: m[1] + "(\"" + scope + "\"): the scope is not declared in " + MANIFEST_FILE + "#/auth/scopes, so no caller can have it" });
    }
  }
  return issues;
}

/** The manifest and migration files of a package. */
function packageFiles(name: string, zip: Uint8Array): { manifest: RootstockManifest; files: Files } {
  const files = readZip(zip);
  const raw = files.get(MANIFEST_FILE);
  if (!raw) throw new CliError(name + " has no " + MANIFEST_FILE);
  const r = validateManifest(JSON.parse(new TextDecoder().decode(raw)));
  if (!r.ok) throw new CliError(name + ": " + MANIFEST_FILE + " is invalid");
  return { manifest: r.manifest, files };
}

/** Migration files of a package or a source directory. */
async function loadFiles(path: string): Promise<{ manifest: RootstockManifest; files: Files }> {
  const abs = resolve(path);
  if (!existsSync(abs)) throw new CliError(path + " does not exist");
  if (statSync(abs).isDirectory()) {
    const { manifest } = await readManifest(abs);
    return { manifest, files: (await readMigrations(abs, manifest)).files };
  }
  return packageFiles(path, await readFile(abs));
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Migrations only move forward: every migration of before is in after, unchanged, and new ones come after them. */
export function compareMigrations(before: { manifest: RootstockManifest; files: Files }, after: { manifest: RootstockManifest; files: Files }): Issue[] {
  const issues: Issue[] = [];
  for (const dir of migrationDirs(before.manifest)) {
    const old = listMigrations(before.files.keys(), dir);
    const now = listMigrations(after.files.keys(), dir);
    const top = old.length ? old[old.length - 1]!.version : 0;
    for (const m of old) {
      const cur = after.files.get(m.path);
      if (!cur) issues.push({ severity: "error", where: m.path, message: "was applied by the previous version and is missing; migrations are never removed" });
      else if (!same(cur, before.files.get(m.path)!)) issues.push({ severity: "error", where: m.path, message: "was applied by the previous version and has changed; add a new migration instead (E_MIGRATION_CHANGED)" });
    }
    for (const m of now) {
      if (m.version <= top && !before.files.has(m.path)) issues.push({ severity: "error", where: m.path, message: "is numbered " + m.version + " but the previous version already reached " + top + "; number it after" });
    }
    if (!migrationDirs(after.manifest).includes(dir)) issues.push({ severity: "warning", where: MANIFEST_FILE, message: "no sql resource uses " + dir + " any more; its database is kept but no longer bound" });
  }
  return issues;
}

export interface CheckOptions {
  dir?: string;
  entry?: string;
  /** The previous package (.rootstock) or source directory, or a downloaded package (name for messages, ZIP bytes). */
  against?: string | { name: string; zip: Uint8Array };
}

export interface CheckResult {
  manifest: RootstockManifest;
  digest: string;
  issues: Issue[];
}

export async function check(opts: CheckOptions = {}): Promise<CheckResult> {
  const dir = resolve(opts.dir ?? ".");
  const r = await build({ dir, write: false, ...(opts.entry ? { entry: opts.entry } : {}) });
  const issues = [...r.issues];
  for (const source of r.sources) {
    if (/\.(m?[jt]sx?|cjs|cts)$/.test(source)) issues.push(...scanSource(source, await readFile(join(dir, source), "utf8"), r.manifest));
  }
  for (const d of migrationDirs(r.manifest)) {
    let migrations;
    try {
      migrations = listMigrations(r.files.keys(), d);
    } catch (e) {
      issues.push({ severity: "error", where: d, message: (e as Error).message });
      continue;
    }
    for (const m of migrations) issues.push(...lintMigration(m.path, new TextDecoder().decode(r.files.get(m.path))));
    if (!migrations.length) issues.push({ severity: "warning", where: d, message: "has no migrations; the database starts empty" });
  }
  if (opts.against) {
    const before = typeof opts.against === "string" ? await loadFiles(opts.against) : packageFiles(opts.against.name, opts.against.zip);
    issues.push(...compareMigrations(before, { manifest: r.manifest, files: r.files }));
  }
  return { manifest: r.manifest, digest: r.digest, issues };
}
