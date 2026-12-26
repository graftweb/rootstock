/*
 * The admin commands: deployments, rollback, promote, describe, secrets and grant, on the admin API
 * (docs/design §4). Each prints text, or with --json what the gateway answered.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import type { AdminClient } from "@graftweb/rootstock-host";
import type { Deployment, DeploymentHistory, Permission } from "@graftweb/rootstock-protocol";
import { admin, adminClient, adminTarget, ADMIN_OPTIONS } from "./admin.js";
import { readManifest } from "./build.js";
import { CliError } from "./report.js";

export const MANAGE_COMMANDS = ["deployments", "rollback", "promote", "describe", "secrets", "grant"] as const;
export type ManageCommand = (typeof MANAGE_COMMANDS)[number];

export const MANAGE_USAGE = `  deployments             List the app's deployments, newest first; * marks the active one
      --limit <n>           Default 20, at most 200
  rollback                Switch the app back to an earlier deployment (code only: the schema stays)
      --to <deployment>     Default: the deployment that was active before the current one
      --allow-schema-mismatch  Roll back to code that expects an older schema
  promote <draft>         Deploy a draft's package (<id>--draft-<n>) as the next deployment of its app
  describe                The active version, its scopes, public paths and API description
  secrets list            The app's secrets: whether each is set, when, and a fingerprint (never the value)
  secrets set <NAME> [value]
                          Set a secret; without value, read it from stdin
  grant show              The app's grant, and what its active version asks for that the grant lacks
      These take --app <id> (default: the id in ./rootstock.json), and --url, --key, --tenant and
      --private-key as deploy does.`;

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
  const i = history.deployments.findIndex((d) => d.id === history.active);
  if (i < 0) return undefined;
  const current = history.deployments[i]!;
  return history.deployments.slice(i + 1).find((d) => d.status === "superseded" && d.digest !== current.digest);
}

export function formatDeployments(history: DeploymentHistory): string {
  if (!history.deployments.length) return "no deployments";
  const rows = [["", "ID", "VERSION", "SCHEMA", "STATUS", "CREATED", "ERROR"]];
  for (const d of history.deployments) {
    rows.push([d.id === history.active ? "*" : "", d.id, d.version, String(d.schemaVersion), d.status, time(d.createdAt), d.error ? d.error.code + " " + d.error.message : ""]);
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
      json: { type: "boolean" },
    },
  });
  const json = v.json ?? false;
  const print = (value: unknown, text: () => string) => console.log(json ? JSON.stringify(value) : text());
  let args = positionals;
  let sub: string | undefined;
  if (cmd === "secrets" || cmd === "grant") {
    const allowed = cmd === "secrets" ? ["list", "set"] : ["show"];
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

  let app = v.app;
  if (!app) {
    if (!existsSync("rootstock.json")) throw new CliError(cmd + " needs the app id", [], "Pass --app <id>, or run it in the app's directory.");
    app = (await readManifest(".")).manifest.id;
  }

  switch (cmd) {
    case "deployments": {
      const limit = v.limit === undefined ? 20 : Number(v.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new CliError("--limit must be a positive integer");
      const h = await call("deployments", client.deployments(app, { limit }));
      print(h, () => formatDeployments(h));
      return 0;
    }
    case "rollback": {
      let to = v.to;
      if (!to) {
        const h = await call("deployments", client.deployments(app, { limit: 200 }));
        if (!h.active) throw new CliError(app + " has no active deployment");
        const prev = previousDeployment(h);
        if (!prev) throw new CliError(app + " has no earlier deployment to roll back to", [], "rootstock deployments lists them; pass --to <deployment>.");
        to = prev.id;
      }
      const d = await call("rollback", client.rollback(app, { to, ...(v["allow-schema-mismatch"] ? { allowSchemaMismatch: true } : {}) }));
      print(d, () => "rolled back " + app + " to " + d.version + " (from " + to + ") as " + d.id + "; the schema stays at its version");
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
        return lines.join("\n");
      });
      return 0;
    }
    case "secrets": {
      if (sub === "list") {
        const list = await call("secrets", client.secrets(app));
        print(list, () => (list.length ? table([["NAME", "SET", "UPDATED", "FINGERPRINT"], ...list.map((s) => [s.name, s.set ? "yes" : "no", time(s.updatedAt), s.fingerprint ?? "-"])]) : "no secrets"));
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
        call("auth-requests", client.authRequests(app)).catch((e: unknown) => {
          if (e instanceof CliError && e.code === "E_NO_DEPLOYMENT") return undefined;
          throw e;
        }),
      ]);
      print({ grant: grant ?? null, missing: requests?.missing ?? null }, () => {
        const lines: string[] = [];
        if (!grant) lines.push(app + " has no grant");
        else {
          lines.push(app + " grant revision " + grant.revision + (grant.decidedBy ? " by " + grant.decidedBy : "") + (grant.note ? "  (" + grant.note + ")" : ""));
          lines.push("  app:       " + perms(grant.appPermissions).replace(/\n {4}/g, "\n             "));
          lines.push("  delegable: " + perms(grant.delegable).replace(/\n {4}/g, "\n             "));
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
