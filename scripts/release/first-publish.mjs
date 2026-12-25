#!/usr/bin/env node
// The first publication of a release from a maintainer's machine (npm with two-factor authentication), before the
// packages trust publish.yml (docs/contributing/release.md). It builds the release in a git worktree of HEAD, so the
// working tree is left alone, then publishes every package in dependency order, asking for a one-time password when
// npm wants one (again when it has expired). Versions already on npm are skipped, so it can be stopped and run again.
//
//   node scripts/release/first-publish.mjs [--version 0.1.0] [--dry-run] [--assets <dir>] [--otp <code>]
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { PACKAGES } from "./packages.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
};
const dryRun = args.includes("--dry-run");
const version = (opt("--version", "0.1.0") ?? "").replace(/^v/, "");
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("usage: first-publish.mjs [--version X.Y.Z] [--dry-run] [--assets <dir>] [--otp <code>]");
  process.exit(2);
}
const tag = version.includes("-") ? "next" : "latest";
const assets = resolve(opt("--assets", join(root, "dist", "release", version)));
let otp = opt("--otp", undefined);

const run = (cmd, argv, o = {}) => execFileSync(cmd, argv, { cwd: root, stdio: "inherit", ...o });
const say = (s) => console.log("\n== " + s);

/** npm's file name of a package's tarball. */
const tarball = (name) => (name.startsWith("@") ? name.slice(1).replace("/", "-") : name) + "-" + version + ".tgz";

function checksumsOk(dir) {
  const sums = join(dir, "SHA256SUMS");
  if (!existsSync(sums)) return false;
  for (const line of readFileSync(sums, "utf8").trim().split("\n")) {
    const [hash, file] = line.split(/\s+/);
    if (!file || !existsSync(join(dir, file))) return false;
    if (createHash("sha256").update(readFileSync(join(dir, file))).digest("hex") !== hash) return false;
  }
  return PACKAGES.every((p) => existsSync(join(dir, tarball(p.name))));
}

// —— 1. The assets: built once in a worktree of HEAD, reused when they are complete ——
if (checksumsOk(assets)) {
  say("Reusing the assets in " + assets);
} else {
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim();
  if (status) console.warn("note: the working tree has changes; the release is built from HEAD (" + execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim() + ") without them.");
  const tree = join(root, "dist", "release", "worktree");
  rmSync(assets, { recursive: true, force: true });
  if (existsSync(tree)) run("git", ["worktree", "remove", "--force", tree]);
  mkdirSync(join(root, "dist", "release"), { recursive: true });
  say("Building " + version + " in " + tree);
  run("git", ["worktree", "add", "--detach", tree, "HEAD"]);
  try {
    run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: tree });
    run("sh", ["scripts/release/build-assets.sh", version, assets], { cwd: tree });
  } finally {
    run("git", ["worktree", "remove", "--force", tree]);
  }
  if (!checksumsOk(assets)) {
    console.error("the assets in " + assets + " are incomplete");
    process.exit(1);
  }
}

// —— 2. Who publishes ——
if (!dryRun) {
  const who = spawnSync("npm", ["whoami"], { encoding: "utf8" });
  if (who.status !== 0) {
    console.error("not logged in to npm: run npm login, then this again");
    process.exit(1);
  }
  say("Publishing as " + who.stdout.trim() + " with dist-tag " + tag);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
const askOtp = async (why) => {
  if (!process.stdin.isTTY) throw new Error(why + "; pass --otp <code>");
  return (await rl.question(why + " — one-time password: ")).trim();
};

const published = (name) => {
  const r = spawnSync("npm", ["view", name + "@" + version, "version"], { encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() === version;
};
const needsOtp = (out) => /EOTP|one-time password|OTP/i.test(out);

// —— 3. Publish, in dependency order ——
const done = [];
const skipped = [];
for (const { name } of PACKAGES) {
  const file = join(assets, tarball(name));
  if (!dryRun && published(name)) {
    skipped.push(name);
    console.log(name + "@" + version + " is on npm already: skipped");
    continue;
  }
  for (;;) {
    const argv = ["publish", file, "--access", "public", "--tag", tag];
    if (dryRun) argv.push("--dry-run");
    if (otp) argv.push("--otp", otp);
    const r = spawnSync("npm", argv, { encoding: "utf8" });
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    if (r.status === 0) {
      console.log((dryRun ? "would publish " : "published ") + name + "@" + version);
      done.push(name);
      break;
    }
    if (needsOtp(out) && !dryRun) {
      otp = await askOtp(otp ? "the one-time password was refused or has expired" : "npm asks for a one-time password");
      continue;
    }
    console.error(out.trim());
    console.error("\nstopped at " + name + ". Fix the cause and run this again: published versions are skipped.");
    rl.close();
    process.exit(1);
  }
}
rl.close();
say(dryRun ? "Dry run: " + done.length + " packages would be published" : done.length + " published, " + skipped.length + " already there");
if (!dryRun) console.log("Next: node scripts/release/trust.mjs, so that publish.yml publishes the next releases; then tag this commit v" + version + " (docs/contributing/release.md).");
