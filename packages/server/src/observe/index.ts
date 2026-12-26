/*
 * Observability: one log per app (LogObject) with its requests, platform events and what its
 * worker logged, and GET /v1/apps/{appId}/logs to read it. Every entry is also written to the
 * platform's console as one JSON line ({"rootstock":"log", tenantId, appId, ...entry}), which is
 * what workerd prints and what Cloudflare's Workers Logs keep.
 *
 * Writes are batched per isolate: the first entry for an app schedules a flush FLUSH_MS later,
 * and whatever arrives until then goes with it, so a busy app costs one write per batch rather
 * than one per request.
 */
import { RootstockError, isAppId, type LogEntryType } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { safeDecode } from "../http.js";
import { MAX_PAGE, type LogObject, type LogQuery, type NewLogEntry } from "./object.js";

export { LogObject } from "./object.js";
export type { NewLogEntry } from "./object.js";
export { consoleEntries, MAX_CONSOLE_BATCH, MAX_MESSAGE } from "./entries.js";

/** How long entries wait in the isolate before they are written. */
export const FLUSH_MS = 250;
/** Entries an isolate holds per app until a flush; beyond, the oldest are dropped. */
const MAX_PENDING = 1000;
const TYPES: ReadonlySet<string> = new Set<LogEntryType>(["request", "event", "console", "exception", "alert"]);

export interface Observe {
  /** Add entries to an app's log: printed now, stored within FLUSH_MS (ctx keeps the write alive). */
  record(ctx: { waitUntil(promise: Promise<unknown>): void }, tenantId: string, appId: string, entries: NewLogEntry[]): void;
  /** GET /v1/apps/{appId}/logs; undefined for any other path. */
  handle(request: Request, url: URL, tenantId: string): Promise<Response | undefined>;
}

export function logObjectName(tenantId: string, appId: string): string {
  return "logs:" + tenantId + ":" + appId;
}

export function logObject(env: PlatformEnv, tenantId: string, appId: string): DurableObjectStub<LogObject> {
  const ns = env.LOGS as unknown as DurableObjectNamespace<LogObject>;
  return ns.get(ns.idFromName(logObjectName(tenantId, appId)));
}

// Isolate state: entries waiting for their flush, by app.
const pending = new Map<string, { tenantId: string; appId: string; entries: NewLogEntry[]; scheduledAt: number }>();
/** A flush this overdue is taken as lost (its request ended early): the next entry schedules another. */
const FLUSH_LOST_MS = 10_000;

export function createObserve(env: PlatformEnv): Observe {
  async function flush(key: string): Promise<void> {
    await new Promise((r) => setTimeout(r, FLUSH_MS));
    const batch = pending.get(key);
    pending.delete(key);
    if (!batch?.entries.length) return;
    try {
      await logObject(env, batch.tenantId, batch.appId).append(batch.entries);
    } catch (e) {
      console.error(JSON.stringify({ rootstock: "error", tenantId: batch.tenantId, appId: batch.appId, message: "could not store " + batch.entries.length + " log entries", cause: String(e) }));
    }
  }

  function record(ctx: { waitUntil(promise: Promise<unknown>): void }, tenantId: string, appId: string, entries: NewLogEntry[]): void {
    if (!entries.length) return;
    for (const e of entries) console.log(JSON.stringify({ rootstock: "log", tenantId, appId, ...e }));
    const key = tenantId + "/" + appId;
    let batch = pending.get(key);
    if (!batch) {
      batch = { tenantId, appId, entries: [], scheduledAt: Date.now() };
      pending.set(key, batch);
      ctx.waitUntil(flush(key));
    } else if (Date.now() - batch.scheduledAt > FLUSH_LOST_MS) {
      batch.scheduledAt = Date.now();
      ctx.waitUntil(flush(key));
    }
    batch.entries.push(...entries);
    if (batch.entries.length > MAX_PENDING) batch.entries.splice(0, batch.entries.length - MAX_PENDING);
  }

  async function handle(request: Request, url: URL, tenantId: string): Promise<Response | undefined> {
    const m = /^\/v1\/apps\/([^/]+)\/logs$/.exec(url.pathname);
    if (!m) return undefined;
    if (request.method !== "GET") return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: "GET" } });
    const appId = safeDecode(m[1]!) ?? "";
    if (!isAppId(appId)) throw new RootstockError("E_INVALID_REQUEST", "not a valid app id: " + appId);
    const q = url.searchParams;
    const query: LogQuery = { limit: intParam(q, "limit", 1, MAX_PAGE) ?? 100 };
    const after = intParam(q, "after", 0);
    const before = intParam(q, "before", 0);
    if (after !== undefined) query.after = after;
    if (before !== undefined) query.before = before;
    const type = q.get("type");
    if (type !== null) {
      if (!TYPES.has(type)) throw new RootstockError("E_INVALID_REQUEST", "type is one of " + [...TYPES].join(", "), { type });
      query.type = type as LogEntryType;
    }
    const requestId = q.get("requestId");
    if (requestId) query.requestId = requestId;
    return Response.json(await logObject(env, tenantId, appId).query(query));
  }

  return { record, handle };
}

function intParam(q: URLSearchParams, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const raw = q.get(name);
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new RootstockError("E_INVALID_REQUEST", name + " must be an integer from " + min + (max < Number.MAX_SAFE_INTEGER ? " to " + max : ""), { [name]: raw });
  return n;
}
