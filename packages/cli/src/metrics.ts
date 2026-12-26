/*
 * rootstock metrics: an app's metered usage (GET /v1/apps/{appId}/metrics) as a table.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import type { MetricsSeries } from "@graftweb/rootstock-protocol";
import { admin, adminClient, adminTarget, ADMIN_OPTIONS } from "./admin.js";
import { readManifest } from "./build.js";
import { CliError } from "./report.js";

export const METRICS_USAGE = `  metrics                 The app's metered usage: requests, errors, wall time, events, binding calls, egress
      --since <d>           How far back, as 30m, 24h or 7d (default 24h)
      --step <d>            One row per 5m, 1h or 1d (default 1h)
      --app <id>            Default: the id in ./rootstock.json; and --url, --key, --tenant, --private-key`;

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

export function duration(raw: string, what: string): number {
  const m = /^(\d{1,5})(m|h|d)$/.exec(raw);
  if (!m) throw new CliError(what + " is a duration such as 30m, 24h or 7d");
  return Number(m[1]) * UNITS[m[2]!]!;
}

function bytes(n: number): string {
  if (n < 1024) return n + " B";
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n;
  let u = -1;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return v.toFixed(1) + " " + units[u];
}

/** The series as an aligned table, one row per step with activity, and the totals. */
export function formatMetrics(s: MetricsSeries): string {
  const head = ["time", "requests", "4xx", "5xx", "avg ms", "events", "sql", "kv", "blob", "queue", "egress", "egress bytes"];
  const row = (label: string, p: MetricsSeries["totals"]) => [
    label,
    String(p.requests),
    String(p.clientErrors),
    String(p.errors),
    p.requests ? (p.wallMs / p.requests).toFixed(1) : "-",
    String(p.events),
    String(p.sqlCalls),
    String(p.kvCalls),
    String(p.blobCalls),
    String(p.queueCalls),
    String(p.egressRequests),
    bytes(p.egressBytes),
  ];
  const rows = [head, ...s.points.map((p) => row(new Date(p.at).toISOString().replace(":00.000Z", "Z"), p)), row("total", s.totals)];
  const widths = head.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  ")).join("\n");
}

export async function runMetrics(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({ args: argv, options: { ...ADMIN_OPTIONS, app: { type: "string" }, since: { type: "string", default: "24h" }, step: { type: "string", default: "1h" }, json: { type: "boolean" } } });
  const target = await adminTarget(v, "metrics");
  const client = await adminClient(target);
  let app = v.app;
  if (!app) {
    if (!existsSync("rootstock.json")) throw new CliError("metrics needs the app id", [], "Pass --app <id>, or run it in the app's directory.");
    app = (await readManifest(".")).manifest.id;
  }
  const to = Date.now();
  duration(v.step!, "--step");
  const s = await admin("metrics", target.url, client.getMetrics(app, { from: to - duration(v.since!, "--since"), to, step: v.step! }));
  console.log(v.json ? JSON.stringify(s) : formatMetrics(s));
  return 0;
}
