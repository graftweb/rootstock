#!/usr/bin/env node
// The public API of every published package, as a reviewable snapshot: api/<package>.api.md lists the
// declarations each entry point of package.json "exports" makes public, read from the built .d.ts files,
// and the files an export points at directly (the manifest schema). A change to the public API shows up as a
// diff of these files, which CI refuses until the snapshot is updated in the same change.
//
// npm run build first, then:
//   node scripts/api/surface.mjs            write the snapshot (npm run api:update)
//   node scripts/api/surface.mjs --check    exit 1 when the built API differs from the snapshot (npm run api:check)
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { PACKAGES } from "../release/packages.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const outDir = join(root, "api");
const FENCE = "\u0060\u0060\u0060";

/** The package (name and directory) a file belongs to: the nearest package.json above it. */
function packageOf(file) {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) return { dir, name: JSON.parse(readFileSync(manifest, "utf8")).name };
  }
  return { dir: "/", name: "?" };
}

function entries(pkg) {
  const dir = join(root, "packages", pkg.dir);
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  return Object.entries(manifest.exports).map(([subpath, target]) =>
    typeof target === "string" ? { subpath, file: join(dir, target) } : { subpath, types: join(dir, target.types) },
  );
}

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });

function hasTag(node, name) {
  return ts.getJSDocTags(node).some((tag) => tag.tagName.text === name);
}

function isPrivate(member) {
  if (member.name && ts.isPrivateIdentifier(member.name)) return true;
  return (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Private) !== 0;
}

/** The declaration as the snapshot shows it: no comments, no private class members. */
function print(decl) {
  let node = ts.isVariableDeclaration(decl) ? decl.parent.parent : decl;
  if (ts.isClassDeclaration(node)) {
    node = ts.factory.updateClassDeclaration(
      node,
      node.modifiers,
      node.name,
      node.typeParameters,
      node.heritageClauses,
      node.members.filter((m) => !isPrivate(m)),
    );
  }
  const text = printer.printNode(ts.EmitHint.Unspecified, node, decl.getSourceFile());
  return (hasTag(decl, "deprecated") ? "/** @deprecated */\n" : "") + text;
}

function surface(program, file, ownDir) {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  if (!source) throw new Error("not built: " + relative(root, file) + " (run npm run build)");
  const moduleSymbol = checker.getSymbolAtLocation(source);
  if (!moduleSymbol) return "";
  const blocks = [];
  const exports = checker.getExportsOfModule(moduleSymbol).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const symbol of exports) {
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const decls = (target.declarations ?? []).filter((d) => !hasTag(d, "internal"));
    if (!decls.length) continue;
    const from = packageOf(decls[0].getSourceFile().fileName);
    if (from.dir !== ownDir) {
      const name = target.name === symbol.name ? symbol.name : target.name + " as " + symbol.name;
      blocks.push({ reexport: true, text: "export { " + name + ' } from "' + from.name + '";' });
      continue;
    }
    const text = decls.map(print).join("\n");
    blocks.push({ text: target.name === symbol.name ? text : "// exported as " + symbol.name + "\n" + text });
  }
  // Re-exports one per line, together; every declaration a paragraph of its own.
  return blocks.reduce((out, block, i) => out + (i === 0 ? "" : block.reexport && blocks[i - 1].reexport ? "\n" : "\n\n") + block.text, "");
}

function snapshot() {
  const pkgs = PACKAGES.map((pkg) => ({ ...pkg, dir: join(root, "packages", pkg.dir), short: pkg.dir, entries: entries(pkg) }));
  const typeFiles = pkgs.flatMap((pkg) => pkg.entries.filter((e) => e.types).map((e) => e.types));
  const missing = typeFiles.filter((f) => !existsSync(f));
  if (missing.length) throw new Error("not built: " + missing.map((f) => relative(root, f)).join(", ") + " (run npm run build)");
  const program = ts.createProgram(typeFiles, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    types: ["node"],
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  });
  const files = {};
  for (const pkg of pkgs) {
    const lines = [
      "# " + pkg.name,
      "",
      "<!-- The public API, generated by scripts/api/surface.mjs from the built declarations. Do not edit: run npm run build && npm run api:update, and review the diff. -->",
    ];
    for (const entry of pkg.entries) {
      const specifier = entry.subpath === "." ? pkg.name : pkg.name + entry.subpath.slice(1);
      lines.push("", "## " + specifier, "");
      if (entry.types) {
        lines.push(FENCE + "ts", surface(program, entry.types, pkg.dir), FENCE);
      } else if (entry.file.endsWith(".json")) {
        const json = JSON.stringify(JSON.parse(readFileSync(entry.file, "utf8")), null, 2);
        lines.push(FENCE + "json", json, FENCE);
      } else {
        lines.push("A file: " + relative(pkg.dir, entry.file).split(sep).join("/") + " (its contents are not part of the snapshot).");
      }
    }
    files[pkg.short + ".api.md"] = lines.join("\n") + "\n";
  }
  return files;
}

const files = snapshot();
if (process.argv.includes("--check")) {
  const changed = Object.entries(files).filter(([name, text]) => {
    const path = join(outDir, name);
    return !existsSync(path) || readFileSync(path, "utf8") !== text;
  });
  if (!changed.length) {
    console.log("public API unchanged (" + Object.keys(files).length + " packages)");
    process.exit(0);
  }
  const tmp = mkdtempSync(join(tmpdir(), "rootstock-api-"));
  for (const [name, text] of changed) {
    const fresh = join(tmp, name);
    writeFileSync(fresh, text);
    const old = join(outDir, name);
    const diff = spawnSync("diff", ["-u", "--label", "api/" + name + " (snapshot)", "--label", "api/" + name + " (built)", existsSync(old) ? old : "/dev/null", fresh], { encoding: "utf8" });
    process.stdout.write(diff.stdout || "api/" + name + " differs\n");
  }
  console.error(
    "\nThe public API changed: " + changed.map(([name]) => "api/" + name).join(", ") + ".\n" +
      "If the change is intended, run npm run api:update and commit the snapshot; docs/guide/compatibility.md says which changes need a major release.",
  );
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
for (const [name, text] of Object.entries(files)) writeFileSync(join(outDir, name), text);
console.log("wrote " + Object.keys(files).map((name) => "api/" + name).join(", "));
