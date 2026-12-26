import { METRICS, RootstockError, type MetricName, type MetricValues } from "@graftweb/rootstock-protocol";
import type { NewLogEntry } from "./object.js";

/*
 * Metering: counters per app, added up in the isolate with the log entries and written with them
 * (one write per batch). Requests and events are counted from their log entries; binding calls
 * and egress are counted where they happen (count()).
 */

export type Counters = Partial<MetricValues>;

/** The interval of the finest series: counters are stored per 5 minutes. */
export const BUCKET_MS = 5 * 60_000;
export const DAY_MS = 24 * 60 * 60_000;
/** 5-minute buckets are kept this long; daily ones for DAILY_RETENTION_MS. */
export const BUCKET_RETENTION_MS = 35 * DAY_MS;
export const DAILY_RETENTION_MS = 400 * DAY_MS;

export function zero(): MetricValues {
  return Object.fromEntries(METRICS.map((m) => [m, 0])) as MetricValues;
}

export function add(into: Counters, more: Counters): Counters {
  for (const [k, v] of Object.entries(more) as [MetricName, number][]) if (v) into[k] = (into[k] ?? 0) + v;
  return into;
}

export function isEmpty(c: Counters): boolean {
  return !Object.values(c).some((v) => v);
}

/** What request and event entries count. The smoke check of a deployment (event "health") is the platform's, not the app's. */
export function countEntries(entries: readonly NewLogEntry[]): Counters {
  const c: Counters = {};
  for (const e of entries) {
    if (e.type === "request") {
      add(c, { requests: 1, wallMs: e.wallMs, ...(e.status >= 500 ? { errors: 1 } : e.status >= 400 ? { clientErrors: 1 } : {}) });
    } else if (e.type === "event" && e.event !== "health") {
      add(c, { events: 1, eventWallMs: e.wallMs, ...(e.status < 200 || e.status >= 300 ? { eventErrors: 1 } : {}) });
    }
  }
  return c;
}

/** A body that counts its bytes as they are read; done() gets the total once it ends or is cancelled. */
export function countedBody(body: ReadableStream<Uint8Array>, done: (bytes: number) => void): ReadableStream<Uint8Array> {
  let bytes = 0;
  let reported = false;
  const report = () => {
    if (!reported) {
      reported = true;
      done(bytes);
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush: report,
      cancel: report,
    } as Transformer<Uint8Array, Uint8Array>),
  );
}

/** "5m", "1h", "1d" (or any multiple of 5 minutes, written in m, h or d). */
export function parseStep(raw: string): number {
  const m = /^(\d{1,4})(m|h|d)$/.exec(raw);
  const ms = m ? Number(m[1]) * { m: 60_000, h: 3_600_000, d: DAY_MS }[m[2] as "m" | "h" | "d"] : NaN;
  if (!(ms > 0) || ms % BUCKET_MS !== 0) throw new RootstockError("E_REQUEST_INVALID", "step is a multiple of 5 minutes, such as 5m, 1h or 1d", { step: raw });
  return ms;
}
