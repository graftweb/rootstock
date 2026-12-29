/*
 * The admin commands: deployments, rollback, promote, canary, describe, secrets, grant and shared, on the admin API
 * (docs/design §4). Each prints text, or with --json what the gateway answered.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import type { AdminClient } from "@graftweb/rootstock-host";
import type { Deployment, DeploymentHistory, Permission, SharedResourceInfo } from "@graftweb/rootstock-protocol";
import { admin, adminClient, adminTarget, ADMIN_OPTIONS } from "./admin.js";
import { readManifest } from "./build.js";
import { CliError } from "./report.js";

export const MANAGE_COMMANDS = ["deployments", "rollback", "promote", "canary", "describe", "secrets", "grant", "shared"] as const;
export type ManageCommand = (typeof MANAGE_COMMANDS)[number];

export const MANAGE_USAGE = `  deployments             List the app's deployments, newest first; * marks the active one
      --limit <n>           Default 20, at most 200
  rollback                Switch the app back to an earlier deployment (code only: the schema stays)
      --to <deployment>     Default: the deployment that was active before the current one
      --allow-schema-mismatch  Roll back to code that expects an older schema
  promote <draft>         Deploy a draft's package (<id>--draft-<n>) as the next deployment of its app
  canary promote|abort    End the app's running canary (deploy --canary): make it active now, or roll it back
  describe                The active version, its scopes, public paths, API description and provenance
  secrets list            The app's secrets: whether each is set, when, and a fingerprint (never the value)
  secrets set <NAME> [value]
                          Set a secret; without value, read it from stdin
  grant show              The app's grant, and what its active version asks for that the grant lacks
      These take --app <id> (default: the id in ./rootstock.json), and --url, --key, --tenant and
      --private-key as deploy does.
  shared list             The tenant's shared resources (those in grants): usage, quota, grantees
  shared show <kv|blob> <name>
  shared quota <kv|blob> <name> <size|default>
                          Set a shared resource's quota (bytes, or 200MB, 1GiB), for every app that writes
  shared delete <kv|blob> <name> [--force]
                          Delete everything in it; --force while apps still hold grants on it`;

/** "1024", "200MB" (decimal), "64MiB" (binary): bytes. */
export function parseSize(text: string): number {
  const units: Record<string, number> = { "": 1, k: 1e3, m: 1e6, g: 1e9, t: 1e12, ki: 1024, mi: 1024 ** 2, gi: 1024 ** 3, ti: 1024 ** 4 };
  const m = /^([0-9]+(?:\.[0-9]+)?)\s*([kmgt]i?)?b?$/i.exec(text.trim());
  if (!m) throw new CliError("not a size: " + text, [], "Use bytes, or a number with KB, MB, GB, KiB, MiB, GiB.");
  return Math.floor(Number(m[1]) * units[(m[2] ?? "").toLowerCase()]!);
}

export function formatShared(list: SharedResourceInfo[]): string {
  if (!list.length) return "no shared resources in grants";
  const rows = [["RESOURCE", "BYTES", "OBJECTS", "QUOTA", "GRANTEES"]];
  for (const r of list) {
    rows.push([r.resource, String(r.bytes), String(r.objects), r.quota + (r.quotaSet ? "" : " (default)"), r.grantees.map((g) => g.appId + " [" + g.access + "]").join(", ") || "-"]);
  }
  return table(rows);
}

const time = (ms: number | undefined) => (ms === undefined ? "-" : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z"));

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join("  ").trimEnd()).join("\n");
}

const perms = (list: Permission[]) => (list.length ? list.map((p) => p.resource + " [" + p.access.join(",") + "]").join("\n    ") : "(none)");

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

/** The deployment that was active before the current one: the newest superseded one older than it, with other code. */
export function previousDeployment(history: DeploymentHistory): Deployment | undefined {
  const i = history.items.findIndex((d) => d.id === history.active);
  if (i < 0) return undefined;
  const current = history.items[i]!;
  return history.items.slice(i + 1).find((d) => d.status === "superseded" && d.digest !== current.digest);
}

/** "; served n requests, m failed" for a deployment that had a canary. */
export function canaryCounts(d: Deployment): string {
  return d.canary ? "; it served " + d.canary.served + " request" + (d.canary.served === 1 ? "" : "s") + ", " + d.canary.failed + " failed" : "";
}

export function formatDeployments(history: DeploymentHistory): string {
  if (!history.items.length) return "no deployments";
  const rows = [["", "ID", "VERSION", "SCHEMA", "STATUS", "CREATED", "ERROR"]];
  for (const d of history.items) {
    const status = d.status === "canary" && d.canary ? "canary " + d.canary.percent + "% (" + d.canary.served + "/" + d.canary.requests + ", " + d.canary.failed + " failed)" : d.status;
    rows.push([d.id === history.active ? "*" : "", d.id, d.version, String(d.schemaVersion), status, time(d.createdAt), d.error ? d.error.code + " " + d.error.message : ""]);
  }
  return table(rows);
}

export async function runManage(cmd: ManageCommand, argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ...ADMIN_OPTIONS,
      app: { type: "string" },
      limit: { type: "string" },
      to: { type: "string" },
      "allow-schema-mismatch": { type: "boolean" },
      force: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const json = v.json ?? false;
  const print = (value: unknown, text: () => string) => console.log(json ? JSON.stringify(value) : text());
  let args = positionals;
  let sub: string | undefined;
  if (cmd === "secrets" || cmd === "grant" || cmd === "shared" || cmd === "canary") {
    const allowed = cmd === "secrets" ? ["list", "set"] : cmd === "grant" ? ["show"] : cmd === "canary" ? ["promote", "abort"] : ["list", "show", "quota", "delete"];
    sub = args[0];
    if (!sub || !allowed.includes(sub)) throw new CliError(cmd + " needs a subcommand: " + allowed.join(" or "), [], "Run rootstock help.");
    args = args.slice(1);
  }
  const target = await adminTarget(v, cmd);
  const client: AdminClient = await adminClient(target);
  const call = <T>(what: string, p: Promise<T>) => admin(what, target.url, p);

  if (cmd === "promote") {
    const draft = args[0];
    if (!draft) throw new CliError("promote needs the draft's app id", [], "rootstock promote <id>--draft-<n>");
    const d = await call("promote", client.promote(draft));
    print(d, () => "promoted " + draft + " to " + d.appId + "@" + d.version + " as " + d.id + " (schema " + d.schemaVersion + ")");
    return 0;
  }

  if (cmd === "shared") {
    if (sub === "list") {
      const list = await call("shared", client.listSharedResources());
      print(list, () => formatShared(list.items));
      return 0;
    }
    const [type, name, size] = args;
    if ((type !== "kv" && type !== "blob") || !name) throw new CliError("shared " + sub + " needs a type (kv or blob) and a name", [], "rootstock shared " + sub + " <kv|blob> <name>");
    if (sub === "show") {
      const r = await call("shared " + name, client.getSharedResource(type, name));
      print(r, () => formatShared([r]));
    } else if (sub === "quota") {
      if (size === undefined) throw new CliError("shared quota needs a size, or default", [], "rootstock shared quota <kv|blob> <name> <size|default>");
      const r = await call("shared " + name, client.putSharedResource(type, name, { quota: size === "default" ? null : parseSize(size) }));
      print(r, () => "quota of " + r.resource + " is " + r.quota + " bytes" + (r.quotaSet ? "" : " (default)"));
    } else {
      const r = await call("shared " + name, client.deleteSharedResource(type, name, { force: v.force ?? false }));
      print(r, () => "deleted " + r.deleted + " " + (type === "kv" ? "keys" : "objects") + " from infra:" + type + ":" + name);
    }
    return 0;
  }

  let app = v.app;
  if (!app) {
    if (!existsSync("rootstock.json")) throw new CliError(cmd + " needs the app id", [], "Pass --app <id>, or run it in the app's directory.");
    app = (await readManifest(".")).manifest.id;
  }

  switch (cmd) {
    case "deployments": {
      const limit = v.limit === undefined ? 20 : Number(v.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new CliError("--limit must be a positive integer");
      const h = await call("deployments", client.listDeployments(app, { limit }));
      print(h, () => formatDeployments(h));
      return 0;
    }
    case "rollback": {
      let to = v.to;
      if (!to) {
        const h = await call("deployments", client.listDeployments(app, { limit: 200 }));
        if (!h.active) throw new CliError(app + " has no active deployment");
        const prev = previousDeployment(h);
        if (!prev) throw new CliError(app + " has no earlier deployment to roll back to", [], "rootstock deployments lists them; pass --to <deployment>.");
        to = prev.id;
      }
      const d = await call("rollback", client.rollback(app, { to, ...(v["allow-schema-mismatch"] ? { allowSchemaMismatch: true } : {}) }));
      print(d, () => "rolled back " + app + " to " + d.version + " (from " + to + ") as " + d.id + "; the schema stays at its version");
      return 0;
    }
    case "canary": {
      const d = await call("canary " + sub, client.endCanary(app, sub as "promote" | "abort"));
      print(d, () => (sub === "promote" ? "promoted the canary " + d.id + ": " + d.appId + "@" + d.version + " is active" : "aborted the canary " + d.id + " (" + d.version + "); the active deployment stays") + canaryCounts(d));
      return 0;
    }
    case "describe": {
      const d = await call("describe", client.describe(app));
      print(d, () => {
        const lines = [d.appId + "@" + d.version + (d.deployment ? "  deployment " + d.deployment.id + "  schema " + d.deployment.schemaVersion + "  digest " + d.deployment.digest.slice(0, 12) : "")];
        const scopes = Object.entries(d.scopes);
        lines.push("scopes:" + (scopes.length ? "" : " (none)"));
        for (const [name, s] of scopes) lines.push("  " + name + (s.description ? "  " + s.description : ""));
        if (d.public?.length) lines.push("public: " + d.public.join(", "));
        if (d.api) lines.push("api: " + (d.api.format === "openapi" ? "OpenAPI document (--json shows it)" : "Markdown (--json shows it)"));
        const p = d.provenance;
        if (p?.source || p?.builder) lines.push("source: " + (p.source ? p.source.digest.slice(0, 12) + (p.source.url ? "  " + p.source.url : "") : "-") + (p.builder ? "  built by " + p.builder : ""));
        return lines.join("\n");
      });
      return 0;
    }
    case "secrets": {
      if (sub === "list") {
        const list = await call("secrets", client.listSecrets(app));
        print(list, () => (list.items.length ? table([["NAME", "SET", "UPDATED", "FINGERPRINT"], ...list.items.map((s) => [s.name, s.set ? "yes" : "no", time(s.updatedAt), s.fingerprint ?? "-"])]) : "no secrets"));
        return 0;
      }
      const name = args[0];
      if (!name) throw new CliError("secrets set needs the secret's name", [], "rootstock secrets set <NAME> [value]; without value it is read from stdin.");
      if (args.length > 2) throw new CliError("secrets set takes a name and at most one value");
      const value = args[1] ?? (await readStdin());
      const s = await call("secret " + name, client.putSecret(app, name, value));
      print(s, () => "set " + app + " secret " + s.name + (s.fingerprint ? " (" + s.fingerprint + ")" : ""));
      return 0;
    }
    case "grant": {
      const [grant, requests] = await Promise.all([
        call("grant", client.getGrant(app)),
        call("auth-requests", client.getAuthRequests(app)).catch((e: unknown) => {
          if (e instanceof CliError && e.code === "E_NO_DEPLOYMENT") return undefined;
          throw e;
        }),
      ]);
      print({ grant: grant ?? null, missing: requests?.missing ?? null }, () => {
        const lines: string[] = [];
        if (!grant) lines.push(app + " has no grant");
        else {
          lines.push(app + " grant revision " + grant.revision + (grant.decidedBy ? " by " + grant.decidedBy : "") + (grant.note ? "  (" + grant.note + ")" : ""));
          lines.push("  app:       " + perms(grant.app).replace(/\n {4}/g, "\n             "));
          lines.push("  delegate:  " + perms(grant.delegate).replace(/\n {4}/g, "\n             "));
          lines.push("  offline:   " + (grant.offline ? "yes" : "no"));
        }
        if (!requests) lines.push("no active deployment: nothing is asked for");
        else {
          const m = requests.missing;
          const gaps = [
            ...m.app.map((p) => "app " + p.resource + " [" + p.access.join(",") + "]"),
            ...m.delegate.map((p) => "delegate " + p.resource + " [" + p.access.join(",") + "]"),
            ...(m.offline ? ["offline"] : []),
            ...m.egress.map((o) => "egress " + o),
            ...m.public.map((p) => "public " + p),
          ];
          lines.push(gaps.length ? requests.version + " asks for what the grant lacks:\n  " + gaps.join("\n  ") : "the grant covers everything " + requests.version + " asks for");
        }
        return lines.join("\n");
      });
      return 0;
    }
  }
}
