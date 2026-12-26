#!/usr/bin/env node
// Translations of the design document, section by section. The Chinese text is the source; each section of a
// translation records, in a comment under its heading, a hash of the source section it was translated from:
//
//   ## 5. CLI
//   <!-- zh: 3f2a9c01b7de -->
//
// node scripts/docs/translations.mjs                  list sections whose source changed since (or that are missing)
// node scripts/docs/translations.mjs --check          the same, and exit 1 when there is any
// node scripts/docs/translations.mjs --stamp 5 8.4    after updating those sections: record the source's current hashes
// node scripts/docs/translations.mjs --stamp all
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const PAIRS = [{ source: "docs/design/README.md", translation: "docs/design/en/README.md" }];

const HEADING = /^(#{2,3}) (\d+(?:\.\d+)?)[.\s]/;
const STAMP = /^<!-- zh: ([0-9a-f]{12}) -->$/;

/** Sections by number ("0" is the text before the first numbered heading): the lines of each, heading first. */
function sections(text) {
  const out = new Map();
  let key = "0";
  let lines = [];
  for (const line of text.split("\n")) {
    const m = HEADING.exec(line);
    if (m) {
      out.set(key, lines);
      key = m[2];
      lines = [];
    }
    lines.push(line);
  }
  out.set(key, lines);
  return out;
}

/** The hash of a source section: its text with trailing blank lines dropped. */
function hash(lines) {
  return createHash("sha256").update(lines.join("\n").trimEnd()).digest("hex").slice(0, 12);
}

/** The stamp of a translated section: on the line after its heading (the first line for section 0). */
function stampOf(lines, key) {
  const line = key === "0" ? lines.find((l) => STAMP.test(l)) : lines[1];
  return line && STAMP.exec(line)?.[1];
}

const args = process.argv.slice(2);
const check = args.includes("--check");
const stampAt = args.indexOf("--stamp");
const toStamp = stampAt < 0 ? undefined : args.slice(stampAt + 1).filter((a) => !a.startsWith("--"));
const annotate = Boolean(process.env.GITHUB_ACTIONS);
let problems = 0;

for (const pair of PAIRS) {
  const source = sections(readFileSync(join(root, pair.source), "utf8"));
  const file = join(root, pair.translation);
  const translation = sections(readFileSync(file, "utf8"));
  if (toStamp) {
    const all = toStamp.includes("all");
    for (const [key, lines] of translation) {
      if (!all && !toStamp.includes(key)) continue;
      const src = source.get(key);
      if (!src) throw new Error(pair.translation + ": section " + key + " is not in " + pair.source);
      const stamp = "<!-- zh: " + hash(src) + " -->";
      if (key === "0") {
        const i = lines.findIndex((l) => STAMP.test(l));
        if (i >= 0) lines[i] = stamp;
        else lines.splice(1, 0, stamp);
      } else if (STAMP.test(lines[1] ?? "")) lines[1] = stamp;
      else lines.splice(1, 0, stamp);
    }
    writeFileSync(file, [...translation.values()].flat().join("\n"));
    continue;
  }
  for (const [key, lines] of source) {
    const t = translation.get(key);
    const what = !t ? "is missing" : stampOf(t, key) !== hash(lines) ? "changed since it was translated" : undefined;
    if (!what) continue;
    problems++;
    const message = pair.source + " section " + (key === "0" ? "(intro)" : key) + " " + what + "; update " + pair.translation + ", then: node scripts/docs/translations.mjs --stamp " + key;
    console.log(annotate ? "::warning file=" + pair.translation + "::" + message : message);
  }
  for (const key of translation.keys()) {
    if (!source.has(key)) {
      problems++;
      console.log(pair.translation + " section " + key + " is not in " + pair.source);
    }
  }
}
if (!toStamp && problems === 0) console.log("translations are up to date");
process.exit(check && problems > 0 ? 1 : 0);
