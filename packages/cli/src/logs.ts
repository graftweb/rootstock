/*
 * rootstock logs: an app's log (GET /v1/apps/{appId}/logs), and following it. dev prints the
 * same lines from the JSON lines workerd writes ({"rootstock":"log", …}), see formatLogLine.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import type { AdminClient, LogQuery } from "@graftweb/rootstock-host";
import type { LogEntry, LogEntryType } from "@graftweb/rootstock-protocol";
import { admin, adminClient, adminTarget, ADMIN_OPTIONS } from "./admin.js";
import { readManifest } from "./build.js";
import { CliError } from "./report.js";

export const LOGS_USAGE = `  logs                    The app's log: requests, events, console output and exceptions, oldest first
      --follow, -f          Keep printing new entries
      --limit <n>           Entries to show first, default 50, at most 1000
      --type <type>         Only request, event, console, exception or alert entries
      --request <id>        Only the entries of one request (its Rootstock-Request-Id)
      --app <id>            Default: the id in ./rootstock.json; and --url, --key, --tenant, --private-key`;

const TYPES = ["request", "event", "console", "exception", "alert"];
/** How often --follow asks for new entries. */
export const FOLLOW_MS = 1000;

/** One entry as one line (the id is not shown). time "iso" (logs) or "clock" (dev, local time of day). */
export function formatEntry(e: LogEntry, options: { time?: "iso" | "clock"; app?: string } = {}): string {
  const d = new Date(e.occurredAt);
  const time =
    options.time === "clock"
      ? [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":") + "." + String(d.getMilliseconds()).padStart(3, "0")
      : d.toISOString();
  const app = options.app ? options.app + " " : "";
  const req = e.requestId ? "  #" + e.requestId.slice(0, 8) : "";
  switch (e.type) {
    case "request":
      return time + " " + app + e.method + " " + e.path + " " + e.status + " " + e.wallMs + "ms" + (e.code ? " " + e.code : "") + (e.callerApp ? " (from " + e.callerApp + ")" : "") + (e.principal ? " " + e.principal : "") + req;
    case "event":
      return time + " " + app + "event " + e.event + " " + e.status + " " + e.wallMs + "ms" + (e.error ? " " + e.error : "") + req;
    case "alert":
      return time + " " + app + "alert " + e.resource + ": " + e.message;
    default:
      return time + " " + app + (e.type === "exception" ? "exception" : e.level) + ": " + e.message + req;
  }
}

/**
 * A line of workerd's output for dev: a log entry formatted, anything else as it is. The app id
 * is shown only for entries of other apps than `app`.
 */
export function formatLogLine(line: string, app?: string): string {
  if (!line.startsWith('{"rootstock":"log"')) return line;
  try {
    const e = JSON.parse(line) as LogEntry & { appId?: string };
    return formatEntry(e, { time: "clock", ...(e.appId && e.appId !== app ? { app: e.appId } : {}) });
  } catch {
    return line;
  }
}

/** Print the newest entries, then (follow) every new one until the signal aborts. */
export async function followLogs(
  client: AdminClient,
  appId: string,
  options: { query?: LogQuery; follow?: boolean; print: (entry: LogEntry) => void; signal?: AbortSignal; intervalMs?: number; onError?: (e: unknown) => void },
): Promise<void> {
  let page = await client.listLogs(appId, options.query ?? {});
  for (const e of page.items) options.print(e);
  if (!options.follow) return;
  const { limit: _limit, before: _before, ...filter } = options.query ?? {};
  let cursor = page.cursor;
  while (!options.signal?.aborted) {
    await new Promise<void>((r) => {
      const t = setTimeout(r, options.intervalMs ?? FOLLOW_MS);
      options.signal?.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
    });
    if (options.signal?.aborted) return;
    try {
      page = await client.listLogs(appId, { ...filter, limit: 1000, ...(cursor ? { after: cursor } : {}) });
    } catch (e) {
      if (!options.onError) throw e;
      options.onError(e);
      continue;
    }
    for (const e of page.items) options.print(e);
    cursor = page.cursor ?? cursor;
  }
}

export async function runLogs(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      ...ADMIN_OPTIONS,
      app: { type: "string" },
      follow: { type: "boolean", short: "f" },
      limit: { type: "string" },
      type: { type: "string" },
      request: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const limit = v.limit === undefined ? 50 : Number(v.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new CliError("--limit must be from 1 to 1000");
  if (v.type !== undefined && !TYPES.includes(v.type)) throw new CliError("--type is one of " + TYPES.join(", "));
  let app = v.app;
  if (!app) {
    if (!existsSync("rootstock.json")) throw new CliError("logs needs the app id", [], "Pass --app <id>, or run it in the app's directory.");
    app = (await readManifest(".")).manifest.id;
  }
  const target = await adminTarget(v, "logs");
  const client = await adminClient(target);
  const query: LogQuery = { limit, ...(v.type ? { type: v.type as LogEntryType } : {}), ...(v.request ? { requestId: v.request } : {}) };
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  await admin(
    "logs",
    target.url,
    followLogs(client, app, {
      query,
      follow: v.follow ?? false,
      signal: stop.signal,
      print: (e) => console.log(v.json ? JSON.stringify(e) : formatEntry(e)),
      onError: (e) => console.error("logs: " + (e instanceof Error ? e.message : String(e)) + "; retrying"),
    }),
  );
  return 0;
}
