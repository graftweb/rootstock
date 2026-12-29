#!/usr/bin/env node
import { parseArgs } from "node:util";
import { ADMIN_OPTIONS, admin, adminClient, adminTarget } from "./admin.js";
import { build, readManifest } from "./build.js";
import { check, type CheckOptions } from "./check.js";
import { DATA_USAGE, runData } from "./data.js";
import { deploy } from "./deploy.js";
import { LOGS_USAGE, runLogs } from "./logs.js";
import { MANAGE_COMMANDS, MANAGE_USAGE, runManage, type ManageCommand } from "./manage.js";
import { HOST_TYPES_FILE } from "./host-types.js";
import { readHostApi, TYPES_FILE, writeTypes } from "./types.js";
import { METRICS_USAGE, runMetrics } from "./metrics.js";
import { CliError, formatIssues, type Issue } from "./report.js";
import type { ApiDescription, CanaryOptions } from "@graftweb/rootstock-protocol";

const USAGE = `rootstock <command> [options]

Commands:
  build [dir]             Build a .rootstock package from a source directory
      --entry <file>        Worker entry (default: server/index.ts, server/index.js, …)
      --out <file>          Output (default: <dir>/.rootstock/<id>-<version>.rootstock)
      --minify              Minify the bundle
      --no-sourcemap        Do not inline a source map
      --source              Also pack the app's source under source/ (downloadable, never loaded) and
                            record it in rootstock.json's provenance
      --source-url <url>    With --source: where the source is kept too (provenance.source.url)
  check [dir]             Validate rootstock.json, build the worker, check its env and scopes, lint migrations
      --entry <file>
      --against <pkg|dir|active>
                            The deployed package or source: applied migrations must be unchanged.
                            "active" downloads the app's active deployment (needs --url and --key, as deploy)
      --strict              Fail on warnings too
  types [dir]             Write the worker's Env type from rootstock.json (rootstock dev keeps it up to date)
      --out <file>          Default <dir>/${TYPES_FILE}
      --host-api <file|gateway>
                            Also write <dir>/${HOST_TYPES_FILE}: HostClient, env.RS.host() typed from the host's
                            OpenAPI document (a file, or "gateway": what the host put, with --url and --key as deploy)
  deploy [dir|file]       Upload a package and deploy it
      --url <url>           Gateway URL (env ROOTSTOCK_URL)
      --key <key>           Admin API key (env ROOTSTOCK_ADMIN_KEY)
      --tenant <id> --private-key <jwk.json>
                            Or private_key_jwt with the tenant's key (env ROOTSTOCK_TENANT, ROOTSTOCK_PRIVATE_KEY)
      --app <id>            Deploy as another app id, such as a draft "<id>--draft-1"
      --expect <id|none>    Deploy only if this deployment is still active
      --canary <percent>    Serve percent (1-99) of the requests from it first; promoted after
                            --canary-requests (default 100) with at most --canary-error-rate
                            (default 0.05) failed, else rolled back; decided after --canary-minutes
                            (default 30) at the latest. rootstock canary promote|abort ends it early
      --entry <file>
  deploy-cloudflare       Deploy Rootstock itself (the installed @graftweb/rootstock-server) to Cloudflare
      --url <url>           The gateway's public URL (ROOTSTOCK_URL, the token issuer); required
      --name <name>         Worker name (default rootstock)
      --bucket <name>       R2 bucket for blobs, one per deployment (default rootstock-blobs)
      --domain <host>       Attach a custom domain (repeatable)
      --app-origin <t>      "https://{key}.<domain>": every app on its own origin too, with a route
      --zone <name>         The zone of that route (default: the domain)
      --service <o>=<w>     Reach origin o (a tenant's hostUrl, a jwksUri) through a service binding to
                            Worker w of the account, not fetch() (repeatable): a host on Workers
      --secrets-dir <dir>   Where generated secrets are written (default .rootstock)
      --dry-run             Validate with wrangler, upload nothing
                            Needs wrangler (npx wrangler login) and a Workers Paid account
${MANAGE_USAGE}
${LOGS_USAGE}
${METRICS_USAGE}
${DATA_USAGE}
  serve                   Run Rootstock on workerd with a data directory
      --port <n>            Default 8787
      --host <addr>         Default 127.0.0.1
      --data <dir>          Default .rootstock/data
      --url <url>           Public URL (default http://localhost:<port>)
      --workers <n>         Worker processes (gateway, apps) on ports port … port+n-1 (default 1)
      --single-process      One workerd process, not control + sql + workers
      --app-origin <tmpl>   Also serve each app on its own origin, such as "http://{key}.localhost:8787"
                            (env ROOTSTOCK_APP_ORIGIN); also for dev
      --watchdog-interval <s>  Probe every s seconds (default 5); also for dev
      --watchdog-timeout <s>   A probe slower than s seconds fails (default 5)
      --watchdog-failures <n>  Restart workerd after n failed rounds (default 3)
      --no-watchdog         Do not probe or restart workerd
      --retention-days <n>  Keep an uninstalled app's data n days (env ROOTSTOCK_RETENTION_DAYS;
                            default 30; 0: until DELETE /v1/apps/<id>/data); also for dev
      --backup-dir <dir>    Back up the data directory into <dir>/<time> while running
      --backup-every <h>    Every h hours (default 24)
      --backup-keep <n>     Keep the newest n backups (default 7)
  backup                  Copy a data directory consistently, also while serve runs
      --data <dir>          Default .rootstock/data
      --out <dir>           A new directory; restore by starting serve on it (--data)
  dev [dir]               serve, plus deploy dir on every change and a local host
      --tenant <id>         Default dev
      --host-port <n>       The local host, default 8788
      --user <id>           Default user of the local host, default dev-user
      --scope <scopes>      The user's ceiling, default *
      --data <dir>          Default <dir>/.rootstock/dev
      --reset               Delete the local data first (databases, KV, blobs; keys are kept)
      --split               Split into processes as serve does (also with --workers)
  help                    This text

Every command accepts --json for machine-readable output.`;

type Out = { json: boolean };

async function runDeployCloudflare(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      url: { type: "string" },
      name: { type: "string" },
      bucket: { type: "string" },
      domain: { type: "string", multiple: true },
      "app-origin": { type: "string" },
      zone: { type: "string" },
      service: { type: "string", multiple: true },
      "secrets-dir": { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const url = v.url ?? process.env.ROOTSTOCK_URL;
  if (!url) throw new CliError("deploy-cloudflare needs --url", [], "The gateway's public URL, such as https://rootstock.<subdomain>.workers.dev; it is the token issuer, so choose the final one.");
  const { deployCloudflare, parseService } = await import("./cloudflare.js");
  await deployCloudflare({
    url,
    ...(v.name ? { name: v.name } : {}),
    ...(v.bucket ? { bucket: v.bucket } : {}),
    ...(v.domain ? { domains: v.domain } : {}),
    ...(v["app-origin"] ? { appOrigin: v["app-origin"] } : {}),
    ...(v.zone ? { zone: v.zone } : {}),
    ...(v.service ? { services: v.service.map(parseService) } : {}),
    ...(v["secrets-dir"] ? { secretsDir: v["secrets-dir"] } : {}),
    dryRun: v["dry-run"] ?? false,
  });
  return 0;
}

/** --canary and its settings as DeployOptions.canary; the gateway checks the bounds. */
function canaryOption(v: Record<string, string | boolean | undefined>): { canary?: CanaryOptions } {
  const num = (name: string) => {
    const raw = v[name];
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (typeof raw !== "string" || raw.trim() === "" || !Number.isFinite(n)) throw new CliError("--" + name + " must be a number");
    return n;
  };
  const percent = num("canary");
  const settings = { requests: num("canary-requests"), maxErrorRate: num("canary-error-rate"), durationMinutes: num("canary-minutes") };
  if (percent === undefined) {
    if (Object.values(settings).some((s) => s !== undefined)) throw new CliError("--canary-requests, --canary-error-rate and --canary-minutes need --canary <percent>");
    return {};
  }
  return { canary: { percent, ...Object.fromEntries(Object.entries(settings).filter(([, s]) => s !== undefined)) } };
}

function printIssues(issues: Issue[], out: Out): void {
  if (!out.json && issues.length) console.error(formatIssues(issues));
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (cmd === "serve" || cmd === "dev") {
    const { runServer } = await import("./serve.js");
    return runServer(cmd, rest);
  }
  if ((MANAGE_COMMANDS as readonly string[]).includes(cmd)) return runManage(cmd as ManageCommand, rest);
  if (cmd === "logs") return runLogs(rest);
  if (cmd === "deploy-cloudflare") return runDeployCloudflare(rest);
  if (cmd === "metrics") return runMetrics(rest);
  if (cmd === "export" || cmd === "import") return runData(cmd, rest);
  if (cmd === "backup") {
    const { values: b } = parseArgs({ args: rest, options: { data: { type: "string", default: ".rootstock/data" }, out: { type: "string" }, json: { type: "boolean" } } });
    if (!b.out) throw new CliError("backup needs --out <dir>", [], "Pass a new directory for the copy.");
    const { backup } = await import("./backup.js");
    const r = await backup({ dataDir: b.data!, out: b.out });
    if (b.json) console.log(JSON.stringify(r));
    else console.log("backed up " + b.data + " to " + r.out + ": " + r.databases + " databases, " + r.blobs + " blobs, " + r.bytes + " bytes in " + r.ms + " ms");
    return 0;
  }
  const { values: v, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      entry: { type: "string" },
      out: { type: "string" },
      minify: { type: "boolean" },
      "no-sourcemap": { type: "boolean" },
      source: { type: "boolean" },
      "source-url": { type: "string" },
      against: { type: "string" },
      strict: { type: "boolean" },
      "host-api": { type: "string" },
      ...ADMIN_OPTIONS,
      app: { type: "string" },
      expect: { type: "string" },
      canary: { type: "string" },
      "canary-requests": { type: "string" },
      "canary-error-rate": { type: "string" },
      "canary-minutes": { type: "string" },
      json: { type: "boolean" },
    },
  });
  const out: Out = { json: v.json ?? false };
  const dir = positionals[0] ?? ".";
  const entry = v.entry ? { entry: v.entry } : {};
  switch (cmd) {
    case "build": {
      const r = await build({ dir, ...entry, ...(v.out ? { out: v.out } : {}), minify: v.minify ?? false, sourcemap: !v["no-sourcemap"], source: v.source ?? false, ...(v["source-url"] ? { sourceUrl: v["source-url"] } : {}) });
      printIssues(r.issues, out);
      if (out.json) console.log(JSON.stringify({ id: r.manifest.id, version: r.manifest.version, digest: r.digest, out: r.out, files: [...r.files.keys()], issues: r.issues }));
      else console.log("built " + r.out + "\n  " + r.manifest.id + "@" + r.manifest.version + "  digest " + r.digest + "  " + r.files.size + " files, " + r.zip.byteLength + " bytes");
      return 0;
    }
    case "check": {
      let against: CheckOptions["against"] = v.against;
      if (v.against === "active") {
        const target = await adminTarget(v, "check --against active");
        const appId = v.app ?? (await readManifest(dir)).manifest.id;
        const pkg = await admin("download the active package of " + appId, target.url, (await adminClient(target)).getPackage(appId, "active"));
        against = { name: appId + " (active, " + pkg.digest.slice(0, 12) + ")", zip: pkg.zip };
      }
      const r = await check({ dir, ...entry, ...(against ? { against } : {}) });
      const failed = r.issues.some((i) => i.severity === "error" || (v.strict && i.severity === "warning"));
      printIssues(r.issues, out);
      if (out.json) console.log(JSON.stringify({ ok: !failed, id: r.manifest.id, version: r.manifest.version, digest: r.digest, issues: r.issues }));
      else console.log((failed ? "check failed: " : "ok: ") + r.manifest.id + "@" + r.manifest.version + (r.issues.length ? " (" + r.issues.length + " issue" + (r.issues.length > 1 ? "s" : "") + ")" : ""));
      return failed ? 1 : 0;
    }
    case "types": {
      const source = v["host-api"];
      let hostApi: ApiDescription | undefined;
      if (source === "gateway") {
        const target = await adminTarget(v, "types --host-api gateway");
        hostApi = await admin("read the host's API", target.url, (await adminClient(target)).getHostApi());
      } else if (source !== undefined) hostApi = await readHostApi(source);
      const r = await writeTypes({ dir, ...(v.out ? { out: v.out } : {}), ...(hostApi ? { hostApi } : {}) });
      if (out.json) console.log(JSON.stringify(r));
      else for (const f of [r, ...(r.host ? [r.host] : [])]) console.log((f.changed ? "wrote " : "unchanged ") + f.out);
      return 0;
    }
    case "deploy": {
      const target = await adminTarget(v, "deploy");
      const r = await deploy({
        ...target,
        source: dir,
        ...entry,
        ...(v.app ? { app: v.app } : {}),
        ...(v.expect ? { expectedActive: v.expect === "none" ? null : v.expect } : {}),
        ...canaryOption(v),
        onProgress: (m) => out.json || console.error(m),
      });
      if (out.json) console.log(JSON.stringify(r.deployment));
      else if (r.deployment.status === "canary") {
        const c = r.deployment.canary!;
        console.log(
          "canary " + r.deployment.appId + "@" + r.deployment.version + " as " + r.deployment.id + ": " + c.percent + "% of requests until " + c.requests + " are served or " + new Date(c.deadlineAt).toISOString() +
            "\n  rootstock deployments shows its numbers; rootstock canary promote|abort ends it now",
        );
      } else console.log("deployed " + r.deployment.appId + "@" + r.deployment.version + " as " + r.deployment.id + " (schema " + r.deployment.schemaVersion + ")");
      return 0;
    }
    default:
      throw new CliError("unknown command " + cmd, [], "Run rootstock help.");
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    if (e instanceof CliError) {
      if (e.issues.length) console.error(formatIssues(e.issues));
      console.error("error: " + e.message + (e.hint ? "\n  hint: " + e.hint : ""));
    } else if ((e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      console.error("error: " + (e as Error).message + "\n  hint: Run rootstock help.");
    } else {
      console.error(e);
    }
    process.exit(1);
  },
);
