#!/usr/bin/env node
/*
 * Deploys the platform worker to the Cloudflare account wrangler is logged in to.
 *
 *   node packages/server/scripts/deploy-cloudflare.mjs --url https://rootstock.example.com [options]
 *
 *   --url URL        public base URL of the gateway (ROOTSTOCK_URL, also the token issuer); required
 *   --name NAME      worker name (default: "name" in wrangler.jsonc)
 *   --bucket NAME    R2 bucket for blobs (default: "bucket_name" in wrangler.jsonc); give every
 *                    deployment its own (a staging worker must not share production's bucket)
 *   --domain HOST    attach a custom domain (repeatable)
 *   --app-origin T   serve every app on its own origin too, T = "https://{key}.<domain>" (ROOTSTOCK_APP_ORIGIN);
 *                    adds the route "*.<domain>/*". The zone needs a proxied wildcard DNS record for
 *                    "*.<domain>" and a certificate that covers it (docs/guide/app-origins.md)
 *   --zone NAME      the Cloudflare zone of that route (default: <domain>)
 *   --no-build       deploy the existing dist/worker.js
 *   --dry-run        build and validate, upload nothing
 *
 * Every deploy is validated with wrangler's --dry-run first, then prints the version that is live
 * and the one about to be uploaded (the version message is "rootstock <git describe>").
 *
 * Secrets that the worker does not have yet are generated: ROOTSTOCK_KEK (32 random bytes) and
 * ROOTSTOCK_OPERATOR_KEY. Their values are written once to .rootstock/cloudflare-<name>.secrets.json
 * (mode 0600) next to the repository root. Keep the KEK: losing it makes every stored secret and
 * signing key unreadable. Existing secrets are never replaced, with one exception: when the
 * environment has ROOTSTOCK_OPERATOR_KEY, that value is uploaded as the operator key (rotating it;
 * it is not written to the file).
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = resolve(serverDir, "../..");
const configPath = join(serverDir, "wrangler.jsonc");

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

function run(cmd, cmdArgs, { capture = false, allowFailure = false, cwd = serverDir } = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd, stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", encoding: "utf8" });
  if (r.status !== 0 && !allowFailure) {
    if (capture) process.stderr.write(r.stderr ?? "");
    fail(`${cmd} ${cmdArgs.join(" ")} exited with ${r.status}`);
  }
  return r;
}

let deployConfig = configPath;
const wrangler = (cmdArgs, options) => run("npx", ["--no-install", "wrangler", ...cmdArgs, "-c", deployConfig], options);

if (!args.url) fail("--url is required (the public base URL of the gateway)");
let url;
try {
  url = new URL(args.url);
} catch {
  fail(`--url is not a URL: ${args.url}`);
}
if (url.protocol !== "https:" && url.hostname !== "localhost") fail("--url must be https");
const rootstockUrl = url.origin + url.pathname.replace(/\/+$/, "");

// The same rules as parseAppOriginTemplate in @graftweb/rootstock-protocol, for https on the default port.
let appOriginDomain;
if (args["app-origin"]) {
  const m = /^https:\/\/\{key\}((?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)\/?$/.exec(args["app-origin"].trim());
  if (!m) fail(`--app-origin must be "https://{key}.<domain>" with {key} the whole first label: ${args["app-origin"]}`);
  appOriginDomain = m[1].slice(1);
  if (url.hostname === appOriginDomain || url.hostname.endsWith("." + appOriginDomain)) fail("--url must not be under the app origins' domain: every name there is an app");
}

const config = readFileSync(configPath, "utf8");
const name = args.name ?? /"name"\s*:\s*"([^"]+)"/.exec(config)?.[1];
const configBucket = /"bucket_name"\s*:\s*"([^"]+)"/.exec(config)?.[1];
if (!name || !configBucket) fail("cannot read name and bucket_name from wrangler.jsonc");
const bucket = args.bucket ?? configBucket;
if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) fail(`--bucket is not an R2 bucket name: ${bucket}`);
const operatorKey = process.env.ROOTSTOCK_OPERATOR_KEY;

let tmpConfig;
if (bucket !== configBucket || appOriginDomain) {
  // A copy next to the original, so that its relative paths still resolve.
  tmpConfig = join(serverDir, `.wrangler.${process.pid}.jsonc`);
  let copy = config.replace(/("bucket_name"\s*:\s*")[^"]+"/, `$1${bucket}"`);
  // A wildcard route needs its zone named (the --route flag cannot say it).
  const route = { pattern: `*.${appOriginDomain}/*`, zone_name: args.zone ?? appOriginDomain };
  if (appOriginDomain) copy = copy.replace("{", `{\n  "routes": ${JSON.stringify([route])},`);
  writeFileSync(tmpConfig, copy);
  deployConfig = tmpConfig;
  process.on("exit", () => rmSync(tmpConfig, { force: true }));
}

function describeSource() {
  const r = spawnSync("git", ["describe", "--tags", "--always", "--dirty"], { cwd: repoDir, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "unknown";
}

/** The message of the version serving the worker now, or undefined before its first deploy. */
function liveVersion() {
  const r = wrangler(["deployments", "status", "--name", name, "--json"], { capture: true, allowFailure: true });
  if (r.status !== 0) return undefined;
  try {
    const d = JSON.parse(r.stdout);
    const ids = (d.versions ?? []).map((v) => v.version_id).filter(Boolean);
    const messages = [];
    for (const id of ids) {
      const v = wrangler(["versions", "view", id, "--name", name, "--json"], { capture: true, allowFailure: true });
      const message = v.status === 0 ? JSON.parse(v.stdout)?.annotations?.["workers/message"] : undefined;
      messages.push(`${id}${message ? ` (${message})` : ""}`);
    }
    return messages.join(", ") || "unknown";
  } catch {
    return "unknown";
  }
}

if (!args["no-build"]) run("npm", ["run", "build", "-w", "packages/protocol", "-w", "packages/server"], { cwd: repoDir });
if (!existsSync(join(serverDir, "dist/worker.js"))) fail("dist/worker.js is missing; build the server first");

const source = describeSource();
const deployArgs = ["deploy", "--name", name, "--var", `ROOTSTOCK_URL:${rootstockUrl}`, "--message", `rootstock ${source}`];
for (const domain of args.domain ?? []) deployArgs.push("--domain", domain);
if (appOriginDomain) deployArgs.push("--var", `ROOTSTOCK_APP_ORIGIN:${args["app-origin"].trim().replace(/\/$/, "")}`);

// Validate before anything is uploaded or created.
wrangler([...deployArgs, "--dry-run"]);
if (args["dry-run"]) process.exit(0);

console.log(`${name}: live ${liveVersion() ?? "nothing (first deploy)"}; deploying rootstock ${source}${source.endsWith("-dirty") ? " (uncommitted changes)" : ""}`);

// R2 bucket: create when missing.
if (wrangler(["r2", "bucket", "info", bucket], { capture: true, allowFailure: true }).status !== 0) wrangler(["r2", "bucket", "create", bucket]);

// Secrets: generate the ones the worker does not have yet (a first deploy has none).
const listed = wrangler(["secret", "list", "--name", name, "--format", "json"], { capture: true, allowFailure: true });
let existing = [];
if (listed.status === 0) {
  try {
    existing = JSON.parse(listed.stdout).map((s) => s.name);
  } catch {
    fail("cannot parse wrangler secret list output");
  }
}
const generated = {};
if (!existing.includes("ROOTSTOCK_KEK")) generated.ROOTSTOCK_KEK = randomBytes(32).toString("base64");
if (!existing.includes("ROOTSTOCK_OPERATOR_KEY") && !operatorKey) generated.ROOTSTOCK_OPERATOR_KEY = "rso_" + randomBytes(24).toString("base64url");
const uploaded = { ...generated, ...(operatorKey ? { ROOTSTOCK_OPERATOR_KEY: operatorKey } : {}) };

let tmp;
if (Object.keys(generated).length > 0) {
  const keep = join(repoDir, ".rootstock", `cloudflare-${name}.secrets.json`);
  if (existsSync(keep)) fail(`${keep} exists but the worker lacks those secrets; upload them with wrangler secret bulk, or move the file away`);
  mkdirSync(dirname(keep), { recursive: true });
  writeFileSync(keep, JSON.stringify(generated, null, 2) + "\n", { mode: 0o600 });
  chmodSync(keep, 0o600);
  console.log(`Generated ${Object.keys(generated).join(", ")}; saved to ${keep}.${generated.ROOTSTOCK_KEK ? " Back up ROOTSTOCK_KEK." : ""}`);
}
if (Object.keys(uploaded).length > 0) {
  tmp = mkdtempSync(join(tmpdir(), "rootstock-"));
  const secretsFile = join(tmp, "secrets.json");
  writeFileSync(secretsFile, JSON.stringify(uploaded), { mode: 0o600 });
  deployArgs.push("--secrets-file", secretsFile);
  if (operatorKey) console.log("Setting ROOTSTOCK_OPERATOR_KEY from the environment.");
}

try {
  wrangler(deployArgs);
} finally {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}
console.log(`Rootstock deployed: ${rootstockUrl}`);
