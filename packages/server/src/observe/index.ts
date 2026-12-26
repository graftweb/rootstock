/*
 * Observability: one log per app (LogObject) with its requests, platform events and what its
 * worker logged, and GET /v1/apps/{appId}/logs to read it. Every entry is also written to the
 * platform's console as one JSON line ({"rootstock":"log", tenantId, appId, ...entry}), which is
 * what workerd prints and what Cloudflare's Workers Logs keep.
 *
 * Metering (meter.ts) rides along: request and event entries count themselves, binding calls and
 * egress add counters with count(), and GET /v1/apps/{appId}/metrics reads the series. Usage
 * alerts (webhook.ts) are configured with /v1/metrics/alerts.
 *
 * Writes are batched per isolate: the first entry or counter for an app schedules a flush
 * FLUSH_MS later, and whatever arrives until then goes with it, so a busy app costs one write per
 * batch rather than one per request. On Cloudflare each batch's counters are also one data point
 * in the METRICS Analytics Engine dataset, when it is bound.
 */
import { METRICS, RootstockError, isAppId, type LogEntryType } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { safeDecode } from "../http.js";
import { add, countEntries, DAY_MS, isEmpty, parseStep, type Counters } from "./meter.js";
import { MAX_PAGE, MAX_POINTS, type LogObject, type LogQuery, type NewLogEntry } from "./object.js";
import { handleAlerts } from "./webhook.js";

export { LogObject } from "./object.js";
export type { NewLogEntry } from "./object.js";
export { consoleEntries, MAX_CONSOLE_BATCH, MAX_MESSAGE } from "./entries.js";
export { countedBody, type Counters } from "./meter.js";

/** How long entries wait in the isolate before they are written. */
export const FLUSH_MS = 250;
/** Entries an isolate holds per app until a flush; beyond, the oldest are dropped. */
const MAX_PENDING = 1000;
const TYPES: ReadonlySet<string> = new Set<LogEntryType>(["request", "event", "console", "exception", "alert"]);

export interface Observe {
  /** Add entries to an app's log: printed now, stored within FLUSH_MS (ctx keeps the write alive). */
  record(ctx: { waitUntil(promise: Promise<unknown>): void }, tenantId: string, appId: string, entries: NewLogEntry[]): void;
  /** Add to an app's counters (binding calls, egress); stored with the next batch. */
  count(ctx: { waitUntil(promise: Promise<unknown>): void }, tenantId: string, appId: string, counters: Counters): void;
  /** GET /v1/apps/{appId}/logs and /metrics, and /v1/metrics/alerts; undefined for any other path. */
  handle(request: Request, url: URL, tenantId: string): Promise<Response | undefined>;
}

export function logObjectName(tenantId: string, appId: string): string {
  return "logs:" + tenantId + ":" + appId;
}

export function logObject(env: PlatformEnv, tenantId: string, appId: string): DurableObjectStub<LogObject> {
  const ns = env.LOGS as unknown as DurableObjectNamespace<LogObject>;
  return ns.get(ns.idFromName(logObjectName(tenantId, appId)));
}

// Isolate state: entries and counters waiting for their flush, by app.
const pending = new Map<string, { tenantId: string; appId: string; entries: NewLogEntry[]; counters: Counters; scheduledAt: number }>();
/** A flush this overdue is taken as lost (its request ended early): the next entry schedules another. */
const FLUSH_LOST_MS = 10_000;

export function createObserve(env: PlatformEnv): Observe {
  async function flush(key: string): Promise<void> {
    await new Promise((r) => setTimeout(r, FLUSH_MS));
    const batch = pending.get(key);
    pending.delete(key);
    if (!batch || (!batch.entries.length && isEmpty(batch.counters))) return;
    const counters = add(countEntries(batch.entries), batch.counters);
    const at = batch.scheduledAt;
    if (env.METRICS && !isEmpty(counters)) {
      try {
        env.METRICS.writeDataPoint({ indexes: [batch.tenantId + "/" + batch.appId], blobs: [batch.tenantId, batch.appId], doubles: METRICS.map((m) => counters[m] ?? 0) });
      } catch {
        // Analytics Engine is a copy for the operator; the counters below are what the API reads.
      }
    }
    try {
      await logObject(env, batch.tenantId, batch.appId).append(batch.entries, counters, { tenantId: batch.tenantId, appId: batch.appId }, at);
    } catch (e) {
      console.error(JSON.stringify({ rootstock: "error", tenantId: batch.tenantId, appId: batch.appId, message: "could not store " + batch.entries.length + " log entries and the counters", cause: String(e) }));
    }
  }

  function batchFor(ctx: { waitUntil(promise: Promise<unknown>): void }, tenantId: string, appId: string) {
    const key = tenantId + "/" + appId;
    let batch = pending.get(key);
    if (!batch) {
      batch = { tenantId, appId, entries: [], counters: {}, scheduledAt: Date.now() };
      pending.set(key, batch);
      ctx.waitUntil(flush(key));
    } else if (Date.now() - batch.scheduledAt > FLUSH_LOST_MS) {
      batch.scheduledAt = Date.now();
      ctx.waitUntil(flush(key));
    }
    return batch;
  }

  function record(ctx: { waitUntil(promise: Promise<unknown>): void }, tenantId: string, appId: string, entries: NewLogEntry[]): void {
    if (!entries.length) return;
    for (const e of entries) console.log(JSON.stringify({ rootstock: "log", tenantId, appId, ...e }));
    const batch = batchFor(ctx, tenantId, appId);
    batch.entries.push(...entries);
    if (batch.entries.length > MAX_PENDING) {
      // Dropped entries still count.
      add(batch.counters, countEntries(batch.entries.slice(0, batch.entries.length - MAX_PENDING)));
      batch.entries.splice(0, batch.entries.length - MAX_PENDING);
    }
  }

  function count(ctx: { waitUntil(promise: Promise<unknown>): void }, tenantId: string, appId: string, counters: Counters): void {
    if (isEmpty(counters)) return;
    add(batchFor(ctx, tenantId, appId).counters, counters);
  }

  async function handle(request: Request, url: URL, tenantId: string): Promise<Response | undefined> {
    if (url.pathname === "/v1/metrics/alerts") return handleAlerts(env, request, tenantId);
    const metrics = /^\/v1\/apps\/([^/]+)\/metrics$/.exec(url.pathname);
    if (metrics) return handleMetrics(request, url, tenantId, metrics[1]!);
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

  async function handleMetrics(request: Request, url: URL, tenantId: string, rawAppId: string): Promise<Response> {
    if (request.method !== "GET") return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: "GET" } });
    const appId = safeDecode(rawAppId) ?? "";
    if (!isAppId(appId)) throw new RootstockError("E_INVALID_REQUEST", "not a valid app id: " + appId);
    const q = url.searchParams;
    const stepMs = parseStep(q.get("step") ?? "1h");
    const to = intParam(q, "to", 0) ?? Date.now();
    const from = intParam(q, "from", 0) ?? to - DAY_MS;
    if (from >= to) throw new RootstockError("E_INVALID_REQUEST", "from must be before to");
    if ((to - from) / stepMs > MAX_POINTS) throw new RootstockError("E_INVALID_REQUEST", "at most " + MAX_POINTS + " steps; use a larger step", { steps: Math.ceil((to - from) / stepMs) });
    return Response.json(await logObject(env, tenantId, appId).series(appId, from, to, stepMs));
  }

  return { record, count, handle };
}

function intParam(q: URLSearchParams, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const raw = q.get(name);
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new RootstockError("E_INVALID_REQUEST", name + " must be an integer from " + min + (max < Number.MAX_SAFE_INTEGER ? " to " + max : ""), { [name]: raw });
  return n;
}
