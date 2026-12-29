/*
 * rootstock deploy-cloudflare: deploy the platform worker of the installed @graftweb/rootstock-server
 * (its dist/worker.js and wrangler.jsonc) to the Cloudflare account wrangler is logged in to. Unlike
 * deploy, which publishes an app to a running Rootstock, this deploys Rootstock itself.
 *
 * Every deploy is validated with wrangler's --dry-run first, then prints the version that is live and
 * the one about to be uploaded. Secrets the worker does not have yet are generated: ROOTSTOCK_KEK
 * (32 random bytes) and ROOTSTOCK_OPERATOR_KEY, written once to <secretsDir>/cloudflare-<name>.secrets.json
 * (mode 0600). Existing secrets are never replaced, except the operator key when ROOTSTOCK_OPERATOR_KEY
 * is in the environment (it is then uploaded, not written to the file).
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CliError } from "./report.js";

export interface CloudflareDeployOptions {
  /** The gateway's public URL (ROOTSTOCK_URL, the token issuer). */
  url: string;
  /** Worker name. Default: the name in the server's wrangler.jsonc ("rootstock"). */
  name?: string;
  /** R2 bucket for blobs; every deployment needs its own. Default: the one in wrangler.jsonc. */
  bucket?: string;
  domains?: string[];
  /** "https://{key}.<domain>": serve every app on its own origin too, with a route for "*.<domain>/*". */
  appOrigin?: string;
  /** The zone of that route. Default: the app origins' domain. */
  zone?: string;
  /**
   * Origins the platform reaches through a service binding to a Worker of the account instead of
   * fetch(): a host on Workers, whose *.workers.dev address Cloudflare refuses to Workers of the same account.
   */
  services?: { origin: string; service: string }[];
  /** Validate, upload nothing. */
  dryRun?: boolean;
  /** Where generated secrets are kept. Default: .rootstock in the working directory. */
  secretsDir?: string;
  /** The version message. Default: "rootstock-server <version>". */
  message?: string;
  /** The @graftweb/rootstock-server package directory. Default: the installed one. */
  serverDir?: string;
  log?: (line: string) => void;
  /** The wrangler command. Default: the project's own (npx --no-install wrangler). */
  wrangler?: string[];
}

const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** --service "<origin>=<worker>": the origin (https, as fetch() would see it) and the Worker that serves it. */
export function parseService(value: string): { origin: string; service: string } {
  const i = value.lastIndexOf("=");
  const origin = i > 0 ? value.slice(0, i) : "";
  const service = i > 0 ? value.slice(i + 1) : "";
  let url: URL | undefined;
  try {
    url = new URL(origin);
  } catch {
    url = undefined;
  }
  if (!url || url.protocol !== "https:" || url.origin !== origin.replace(/\/$/, "") || !WORKER_NAME.test(service)) {
    throw new CliError('--service must be "<origin>=<worker>", such as https://erp.example.com=erp-host: ' + value);
  }
  return { origin: url.origin, service };
}

/** The installed @graftweb/rootstock-server's directory. */
export function serverPackageDir(from = process.cwd()): string {
  const require = createRequire(join(resolve(from), "package.json"));
  let worker: string;
  try {
    worker = require.resolve("@graftweb/rootstock-server/worker.js");
  } catch {
    throw new CliError("deploy-cloudflare needs @graftweb/rootstock-server", [], "npm install -D @graftweb/rootstock-server");
  }
  return dirname(dirname(worker));
}

/** The app origins' domain of a template, by the rules of parseAppOriginTemplate for https on the default port. */
function appOriginDomain(template: string, gateway: URL): string {
  const m = /^https:\/\/\{key\}((?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)\/?$/.exec(template.trim());
  if (!m) throw new CliError('--app-origin must be "https://{key}.<domain>" with {key} the whole first label: ' + template);
  const domain = m[1]!.slice(1);
  if (gateway.hostname === domain || gateway.hostname.endsWith("." + domain)) throw new CliError("--url must not be under the app origins' domain: every name there is an app");
  return domain;
}

export async function deployCloudflare(o: CloudflareDeployOptions): Promise<void> {
  const log = o.log ?? ((line: string) => console.log(line));
  let url: URL;
  try {
    url = new URL(o.url);
  } catch {
    throw new CliError("--url is not a URL: " + o.url);
  }
  if (url.protocol !== "https:" && url.hostname !== "localhost") throw new CliError("--url must be https");
  const rootstockUrl = url.origin + url.pathname.replace(/\/+$/, "");
  const domain = o.appOrigin ? appOriginDomain(o.appOrigin, url) : undefined;

  const serverDir = o.serverDir ?? serverPackageDir();
  const worker = join(serverDir, "dist", "worker.js");
  const configFile = join(serverDir, "wrangler.jsonc");
  if (!existsSync(worker) || !existsSync(configFile)) throw new CliError(serverDir + " has no dist/worker.js and wrangler.jsonc", [], "Build the server first, or install a published @graftweb/rootstock-server.");
  const config = readFileSync(configFile, "utf8");
  const name = o.name ?? /"name"\s*:\s*"([^"]+)"/.exec(config)?.[1];
  const configBucket = /"bucket_name"\s*:\s*"([^"]+)"/.exec(config)?.[1];
  if (!name || !configBucket) throw new CliError("cannot read name and bucket_name from " + configFile);
  const bucket = o.bucket ?? configBucket;
  if (!BUCKET.test(bucket)) throw new CliError("--bucket is not an R2 bucket name: " + bucket);
  const version = (JSON.parse(readFileSync(join(serverDir, "package.json"), "utf8")) as { version: string }).version;
  const message = o.message ?? "rootstock-server " + version;

  // The package's configuration, in a directory of its own: the worker by absolute path, the bucket, the route.
  const work = mkdtempSync(join(tmpdir(), "rootstock-cloudflare-"));
  const cleanup = () => rmSync(work, { recursive: true, force: true });
  try {
    let copy = config
      .replace(/^\s*"\$schema"\s*:.*\n/m, "")
      .replace(/("main"\s*:\s*)"[^"]+"/, "$1" + JSON.stringify(worker))
      .replace(/("bucket_name"\s*:\s*")[^"]+"/, "$1" + bucket + '"');
    // A wildcard route needs its zone named (the --route flag cannot say it).
    if (domain) copy = copy.replace("{", '{\n  "routes": ' + JSON.stringify([{ pattern: "*." + domain + "/*", zone_name: o.zone ?? domain }]) + ",");
    // A service binding per --service, and the origins the platform sends to each (ROOTSTOCK_SERVICE_ORIGINS).
    const services = o.services ?? [];
    if (new Set(services.map((x) => x.origin)).size !== services.length) throw new CliError("--service names an origin twice");
    if (services.length) copy = copy.replace("{", '{\n  "services": ' + JSON.stringify(services.map((x, i) => ({ binding: "ROOTSTOCK_SERVICE_" + i, service: x.service }))) + ",");
    const deployConfig = join(work, "wrangler.jsonc");
    writeFileSync(deployConfig, copy);

    const command = o.wrangler ?? ["npx", "--no-install", "wrangler"];
    const wrangler = (args: string[], options: { capture?: boolean; allowFailure?: boolean } = {}) => {
      const r = spawnSync(command[0]!, [...command.slice(1), ...args, ...(args[0] === "--version" ? [] : ["-c", deployConfig])], { stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit", encoding: "utf8" });
      if (r.error) throw new CliError("cannot run " + command.join(" ") + ": " + r.error.message, [], "npm install -D wrangler");
      if (r.status !== 0 && !options.allowFailure) {
        if (options.capture) process.stderr.write(r.stderr ?? "");
        throw new CliError("wrangler " + args[0] + " failed (exit " + r.status + ")");
      }
      return r;
    };
    if (wrangler(["--version"], { capture: true, allowFailure: true }).status !== 0) throw new CliError("deploy-cloudflare needs wrangler", [], "npm install -D wrangler, then npx wrangler login");

    const deployArgs = ["deploy", "--name", name, "--var", "ROOTSTOCK_URL:" + rootstockUrl, "--message", message];
    for (const d of o.domains ?? []) deployArgs.push("--domain", d);
    if (domain) deployArgs.push("--var", "ROOTSTOCK_APP_ORIGIN:" + o.appOrigin!.trim().replace(/\/$/, ""));
    if (services.length) deployArgs.push("--var", "ROOTSTOCK_SERVICE_ORIGINS:" + JSON.stringify(Object.fromEntries(services.map((x, i) => [x.origin, "ROOTSTOCK_SERVICE_" + i]))));

    // Validate before anything is uploaded or created.
    wrangler([...deployArgs, "--dry-run"]);
    if (o.dryRun) return;

    log(name + ": live " + (liveVersion(wrangler, name) ?? "nothing (first deploy)") + "; deploying " + message);
    if (wrangler(["r2", "bucket", "info", bucket], { capture: true, allowFailure: true }).status !== 0) wrangler(["r2", "bucket", "create", bucket]);

    // Secrets: generate the ones the worker does not have yet (a first deploy has none).
    const listed = wrangler(["secret", "list", "--name", name, "--format", "json"], { capture: true, allowFailure: true });
    let existing: string[] = [];
    if (listed.status === 0) {
      try {
        existing = (JSON.parse(listed.stdout) as { name: string }[]).map((s) => s.name);
      } catch {
        throw new CliError("cannot parse the output of wrangler secret list");
      }
    }
    const operatorKey = process.env.ROOTSTOCK_OPERATOR_KEY;
    const generated: Record<string, string> = {};
    if (!existing.includes("ROOTSTOCK_KEK")) generated.ROOTSTOCK_KEK = randomBytes(32).toString("base64");
    if (!existing.includes("ROOTSTOCK_OPERATOR_KEY") && !operatorKey) generated.ROOTSTOCK_OPERATOR_KEY = "rso_" + randomBytes(24).toString("base64url");
    const uploaded = { ...generated, ...(operatorKey ? { ROOTSTOCK_OPERATOR_KEY: operatorKey } : {}) };
    if (Object.keys(generated).length) {
      const keep = join(resolve(o.secretsDir ?? ".rootstock"), "cloudflare-" + name + ".secrets.json");
      if (existsSync(keep)) throw new CliError(keep + " exists but the worker lacks those secrets", [], "Upload them with wrangler secret bulk, or move the file away.");
      mkdirSync(dirname(keep), { recursive: true });
      writeFileSync(keep, JSON.stringify(generated, null, 2) + "\n", { mode: 0o600 });
      chmodSync(keep, 0o600);
      log("Generated " + Object.keys(generated).join(", ") + "; saved to " + keep + "." + (generated.ROOTSTOCK_KEK ? " Back up ROOTSTOCK_KEK." : ""));
    }
    if (Object.keys(uploaded).length) {
      const secretsFile = join(work, "secrets.json");
      writeFileSync(secretsFile, JSON.stringify(uploaded), { mode: 0o600 });
      deployArgs.push("--secrets-file", secretsFile);
      if (operatorKey) log("Setting ROOTSTOCK_OPERATOR_KEY from the environment.");
    }
    wrangler(deployArgs);
    log("Rootstock deployed: " + rootstockUrl);
  } finally {
    cleanup();
  }
}

/** The message of the version serving the worker now, or undefined before its first deploy. */
function liveVersion(wrangler: (args: string[], o: { capture?: boolean; allowFailure?: boolean }) => ReturnType<typeof spawnSync>, name: string): string | undefined {
  const r = wrangler(["deployments", "status", "--name", name, "--json"], { capture: true, allowFailure: true });
  if (r.status !== 0) return undefined;
  try {
    const d = JSON.parse(String(r.stdout)) as { versions?: { version_id?: string }[] };
    const messages: string[] = [];
    for (const id of (d.versions ?? []).map((v) => v.version_id).filter((v): v is string => Boolean(v))) {
      const v = wrangler(["versions", "view", id, "--name", name, "--json"], { capture: true, allowFailure: true });
      const m = v.status === 0 ? (JSON.parse(String(v.stdout)) as { annotations?: Record<string, string> })?.annotations?.["workers/message"] : undefined;
      messages.push(id + (m ? " (" + m + ")" : ""));
    }
    return messages.join(", ") || "unknown";
  } catch {
    return "unknown";
  }
}
