#!/usr/bin/env node
/*
 * Deploys the platform worker from a checkout of the repository: builds it, then does what
 * rootstock deploy-cloudflare (packages/cli/src/cloudflare.ts) does with an installed package, with
 * the version message "rootstock <git describe>" and generated secrets kept in <repository>/.rootstock.
 *
 *   node packages/server/scripts/deploy-cloudflare.mjs --url https://rootstock.example.com [options]
 *
 *   --url URL        public base URL of the gateway (ROOTSTOCK_URL, also the token issuer); required
 *   --name NAME      worker name (default: "name" in wrangler.jsonc)
 *   --bucket NAME    R2 bucket for blobs (default: "bucket_name" in wrangler.jsonc); give every
 *                    deployment its own (a staging worker must not share production's bucket)
 *   --domain HOST    attach a custom domain (repeatable)
 *   --app-origin T   serve every app on its own origin too, T = "https://{key}.<domain>" (ROOTSTOCK_APP_ORIGIN);
 *                    adds the route "*.<domain>/*" (docs/guide/app-origins.md)
 *   --zone NAME      the Cloudflare zone of that route (default: <domain>)
 *   --no-build       deploy the existing build
 *   --dry-run        build and validate, upload nothing
 */
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = resolve(serverDir, "../..");

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    name: { type: "string" },
    bucket: { type: "string" },
    domain: { type: "string", multiple: true },
    "app-origin": { type: "string" },
    zone: { type: "string" },
    "no-build": { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
  },
});

function fail(message) {
  console.error(`deploy-cloudflare: ${message}`);
  process.exit(1);
}

if (!args.url) fail("--url is required (the public base URL of the gateway)");
if (!args["no-build"]) {
  const r = spawnSync("npm", ["run", "build", "-w", "packages/protocol", "-w", "packages/host", "-w", "packages/server", "-w", "packages/cli"], { cwd: repoDir, stdio: "inherit" });
  if (r.status !== 0) fail("the build failed");
}
const git = spawnSync("git", ["describe", "--tags", "--always", "--dirty"], { cwd: repoDir, encoding: "utf8" });
const source = git.status === 0 ? git.stdout.trim() : "unknown";

const { deployCloudflare } = await import("../../cli/dist/cloudflare.js");
try {
  await deployCloudflare({
    url: args.url,
    ...(args.name ? { name: args.name } : {}),
    ...(args.bucket ? { bucket: args.bucket } : {}),
    ...(args.domain ? { domains: args.domain } : {}),
    ...(args["app-origin"] ? { appOrigin: args["app-origin"] } : {}),
    ...(args.zone ? { zone: args.zone } : {}),
    dryRun: args["dry-run"],
    serverDir,
    secretsDir: join(repoDir, ".rootstock"),
    message: `rootstock ${source}${source.endsWith("-dirty") ? " (uncommitted changes)" : ""}`,
    // The repository's own wrangler, wherever the script runs from.
    wrangler: ["npx", "--no-install", "--prefix", repoDir, "wrangler"],
  });
} catch (e) {
  fail(e.message + (e.hint ? `\n  hint: ${e.hint}` : ""));
}
