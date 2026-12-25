#!/usr/bin/env node
// Makes every published package trust .github/workflows/publish.yml of graftweb/rootstock (npm trusted publishing), so
// that releases after the first are published by the workflow, without a token. Needs an npm with "npm trust"
// (a recent npm; --npm "npx -y npm@latest" works too) and a maintainer logged in; asks for one-time passwords as npm
// wants them. Packages that trust the workflow already are skipped. With --replace, a package's other GitHub Actions
// trust relationships (another repository or workflow, such as one from before the repository moved) are revoked
// before the new one is added. Without "npm trust" it prints what to set on npmjs.com instead.
//
//   node scripts/release/trust.mjs [--dry-run] [--replace] [--npm <command>] [--otp <code>]
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
// PACKAGES lists the published packages only; the private workspaces (packages/conformance) are never on npm.
import { PACKAGES } from "./packages.mjs";

const REPOSITORY = "graftweb/rootstock";
const WORKFLOW = "publish.yml";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const dryRun = args.includes("--dry-run");
const replace = args.includes("--replace");
const npm = (opt("--npm") ?? "npm").split(" ");
let otp = opt("--otp");

const exec = (argv) => {
  const r = spawnSync(npm[0], [...npm.slice(1), ...argv], { encoding: "utf8" });
  return { ok: r.status === 0, out: (r.stdout ?? "") + (r.stderr ?? "") };
};

if (!exec(["trust", "--help"]).ok) {
  console.log("This npm has no 'npm trust' command (" + exec(["--version"]).out.trim() + "). Run with --npm \"npx -y npm@latest\", or set it up by hand:");
  console.log("on each page below: Trusted Publisher → GitHub Actions; organization or user " + REPOSITORY.split("/")[0] + ", repository " + REPOSITORY.split("/")[1] + ", workflow " + WORKFLOW + ", no environment.\n");
  for (const { name } of PACKAGES) console.log("  https://www.npmjs.com/package/" + name + "/access");
  process.exit(0);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
const askOtp = async (why) => {
  if (!process.stdin.isTTY) throw new Error(why + "; pass --otp <code>");
  return (await rl.question(why + " — one-time password: ")).trim();
};
const needsOtp = (out) => /EOTP|one-time password|OTP/i.test(out);

// Runs an npm command, asking for a one-time password when npm wants one; exits on any other failure.
async function run(name, argv) {
  for (;;) {
    // "npm trust" does not declare --otp, so "--otp <code>" would leave the code as a positional argument.
    const r = exec(otp ? [...argv, "--otp=" + otp] : argv);
    if (r.ok) return r.out;
    if (needsOtp(r.out) && !dryRun) {
      otp = await askOtp(otp ? "the one-time password was refused or has expired" : "npm asks for a one-time password");
      continue;
    }
    console.error(name + ": " + r.out.trim());
    console.error("stopped; run this again once fixed (packages that trust the workflow already are skipped).");
    rl.close();
    process.exit(1);
  }
}

// "npm trust list --json" prints one JSON object per relationship: { id, type, file, repository, ... }.
const relationships = (out) => (out.match(/^\{[\s\S]*?^\}/gm) ?? []).map((s) => JSON.parse(s));

let changed = 0;
for (const { name } of PACKAGES) {
  const list = exec(["trust", "list", name, "--json"]);
  const trusts = list.ok ? relationships(list.out) : [];
  const ours = (c) => c.type === "github" && c.repository === REPOSITORY && c.file === WORKFLOW;
  const others = trusts.filter((c) => c.type === "github" && !ours(c));
  if (trusts.some(ours) && !(replace && others.length)) {
    console.log(name + ": trusts " + REPOSITORY + "/" + WORKFLOW + " already" + (others.length ? "; also " + others.map((c) => c.repository + "/" + c.file).join(", ") + " (--replace revokes them)" : ""));
    continue;
  }
  if (replace) {
    for (const c of others) {
      const argv = ["trust", "revoke", name, "--id=" + c.id];
      if (dryRun) argv.push("--dry-run");
      await run(name, argv);
      console.log(name + ": " + (dryRun ? "would revoke " : "revoked ") + c.repository + "/" + c.file);
    }
  }
  if (!trusts.some(ours)) {
    const argv = ["trust", "github", name, "--file", WORKFLOW, "--repository", REPOSITORY, "--allow-publish", "--yes"];
    if (dryRun) argv.push("--dry-run");
    await run(name, argv);
    console.log(name + ": " + (dryRun ? "would trust " : "trusts ") + REPOSITORY + "/" + WORKFLOW);
  }
  changed++;
}
rl.close();
console.log("\n" + changed + " packages " + (dryRun ? "would be" : "were") + " set up. Releases now go: tag vX.Y.Z → release.yml → publish.yml.");
