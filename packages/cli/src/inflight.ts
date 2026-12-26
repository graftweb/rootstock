/*
 * Which app held up workerd. With ROOTSTOCK_INFLIGHT_LOG the platform writes a line to stdout when
 * an app invocation starts and another when it ends. A busy loop or an endless query stops the
 * process before the end line of the invocation that caused it, and no invocation can start after
 * it: the watchdog blames the most recently started one that never ended. When rootstock serve splits
 * the platform into processes, the state processes write such lines for each call to an app's
 * objects (its SQL database, say), without a deployment or request id.
 */
import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

/** The source field of the platform's lines (INFLIGHT_SOURCE of @graftweb/rootstock-server). */
export const INFLIGHT_SOURCE = "rootstock-inflight";
const PREFIX = '{"source":"' + INFLIGHT_SOURCE + '"';

export interface Invocation {
  id: string;
  tenantId: string;
  appId: string;
  /** Absent for calls to an app's objects: the active deployment is blamed. */
  deployment?: string;
  requestId: string;
  /** "request", or the platform event ("scheduled", "queue"). */
  kind: string;
  /** Epoch ms when the watchdog read the start line. */
  startedAt: number;
}

export class InflightTracker {
  private readonly open = new Map<string, Invocation>();

  constructor(private readonly max = 10_000) {}

  /** Read one line of output; resolves to whether it was the platform's (and so not the app's or workerd's own). */
  line(text: string, now = Date.now()): boolean {
    if (!text.startsWith(PREFIX)) return false;
    let o: Partial<Invocation> & { phase?: string };
    try {
      o = JSON.parse(text) as typeof o;
    } catch {
      return false;
    }
    if (typeof o.id !== "string") return true;
    if (o.phase === "end") this.open.delete(o.id);
    else if (o.phase === "start" && typeof o.tenantId === "string" && typeof o.appId === "string") {
      // Lost end lines must not grow the map without bound: forget the oldest.
      if (this.open.size >= this.max) this.open.delete(this.open.keys().next().value!);
      this.open.set(o.id, {
        id: o.id,
        tenantId: o.tenantId,
        appId: o.appId,
        ...(typeof o.deployment === "string" ? { deployment: o.deployment } : {}),
        requestId: String(o.requestId ?? ""),
        kind: String(o.kind ?? "request"),
        startedAt: now,
      });
    }
    return true;
  }

  /** Invocations that started and did not end, oldest first. */
  inflight(): Invocation[] {
    return [...this.open.values()];
  }

  /** The invocation to blame for a hang: the most recently started one that did not end. */
  suspect(): Invocation | undefined {
    let last: Invocation | undefined;
    for (const v of this.open.values()) last = v;
    return last;
  }
}

/**
 * Read a child's stdout line by line: the platform's in-flight lines feed a tracker, the others go
 * to `forward` (or nowhere). The child's stdout must be a pipe.
 */
export function trackInflight(child: ChildProcess, forward?: (line: string) => void): InflightTracker {
  const tracker = new InflightTracker();
  if (!child.stdout) return tracker;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (text) => {
    if (!tracker.line(text)) forward?.(text);
  });
  return tracker;
}
