/* What an app worker may put in its log; shared by the platform and the wrapper it adds to workers. */
import type { ConsoleLevel } from "@graftweb/rootstock-protocol";
import type { NewLogEntry } from "./object.js";

/** Longest console message kept, in characters. */
export const MAX_MESSAGE = 4096;
/** Most console entries one call from a worker may carry. */
export const MAX_CONSOLE_BATCH = 100;

const LEVELS: ReadonlySet<string> = new Set<ConsoleLevel>(["debug", "info", "log", "warn", "error"]);

/**
 * Console entries an app worker sent (env.RS's log call): only console and exception entries,
 * levels and sizes checked, times no later than now. Anything else is dropped.
 */
export function consoleEntries(raw: unknown, deployment: string, now = Date.now()): NewLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: NewLogEntry[] = [];
  for (const e of raw.slice(0, MAX_CONSOLE_BATCH) as unknown[]) {
    if (!e || typeof e !== "object") continue;
    const { type, level, message, at, requestId } = e as Record<string, unknown>;
    if ((type !== "console" && type !== "exception") || typeof level !== "string" || !LEVELS.has(level) || typeof message !== "string") continue;
    out.push({
      type,
      level: level as ConsoleLevel,
      message: message.length > MAX_MESSAGE ? message.slice(0, MAX_MESSAGE) + "…" : message,
      occurredAt: typeof at === "number" && Number.isFinite(at) ? Math.min(at, now) : now,
      deployment,
      ...(typeof requestId === "string" && requestId.length <= 64 ? { requestId } : {}),
    });
  }
  return out;
}
