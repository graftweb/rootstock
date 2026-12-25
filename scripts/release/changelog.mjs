#!/usr/bin/env node
// A release's notes: docs/release-notes/X.Y.Z.md as of the tag (written for users) when there is one, its relative
// links made absolute; otherwise the feat, fix and perf commit subjects since the previous release tag.
// Usage: changelog.mjs <tag> [<previous tag>]
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const exists = (ref) => {
  try {
    git("rev-parse", "--verify", "--quiet", ref);
    return true;
  } catch {
    return false;
  }
};
const tag = process.argv[2] ?? "HEAD";
const head = exists(tag + "^{commit}") ? tag : "HEAD";
let previous = process.argv[3];
if (!previous) {
  try {
    previous = git("describe", "--tags", "--abbrev=0", "--match", "v*", head + "^");
  } catch {
    previous = "";
  }
}

const version = tag.replace(/^v/, "");
let notes = null;
for (const name of new Set([version, version.replace(/-.*$/, "")])) {
  const path = "docs/release-notes/" + name + ".md";
  let text;
  try {
    text = git("show", head + ":" + path);
  } catch {
    continue;
  }
  const base = "https://github.com/graftweb/rootstock/blob/" + (exists(tag + "^{commit}") ? tag : "main") + "/" + path;
  notes = text
    .split("\n")
    .filter((l, i) => !(i === 0 && l.startsWith("# ")))
    .join("\n")
    .replace(/\]\((?![a-z][a-z0-9+.-]*:|#)([^)\s]+)\)/gi, (_, link) => "](" + new URL(link, base).href + ")")
    .trim();
  break;
}
if (notes === null) {
  const range = previous ? previous + ".." + head : head;
  const sections = { feat: "Features", fix: "Fixes", perf: "Performance" };
  const lines = { feat: [], fix: [], perf: [] };
  for (const subject of git("log", "--no-merges", "--format=%s", range).split("\n")) {
    const m = /^(feat|fix|perf)(\([^)]*\))?!?: (.+)$/.exec(subject);
    if (m) lines[m[1]].push("- " + (m[2] ? "**" + m[2].slice(1, -1) + "**: " : "") + m[3]);
  }
  notes = Object.entries(sections)
    .filter(([k]) => lines[k].length)
    .map(([k, title]) => "## " + title + "\n\n" + lines[k].join("\n"))
    .join("\n\n");
}
console.log(notes);
