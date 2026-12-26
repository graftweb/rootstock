/*
 * The watchdog of rootstock serve and dev: it keeps a workerd process answering. workerd does not
 * enforce CPU limits, so an endless loop in an app (or an unbounded SQL query) can hold up the
 * process for every tenant; the watchdog probes it and restarts it when it stops answering, and
 * restarts it with a backoff when it exits on its own. Hooks let the caller look at a process before
 * it is replaced (serve.ts blames the app that held it up) and act once the next one is up.
 */
import type { ChildProcess } from "node:child_process";

export interface WatchdogOptions {
  /** Time between probes. Default 5 s. */
  intervalMs: number;
  /** A probe that takes longer fails. Default 5 s. */
  timeoutMs: number;
  /** Consecutive failed probe rounds before a restart. Default 3. */
  failures: number;
  /** Wait after SIGTERM before SIGKILL. Default 2 s. */
  killGraceMs: number;
  /** Delay before a restart after an exit: doubles from initialMs up to maxMs; back to initialMs after resetAfterMs up. */
  backoff: { initialMs: number; maxMs: number; resetAfterMs: number };
  /** Consecutive starts that fail before the watchdog gives up. Default 5. */
  maxStartFailures: number;
}

export const DEFAULT_WATCHDOG: WatchdogOptions = {
  intervalMs: 5000,
  timeoutMs: 5000,
  failures: 3,
  killGraceMs: 2000,
  backoff: { initialMs: 1000, maxMs: 30_000, resetAfterMs: 60_000 },
  maxStartFailures: 5,
};

/** `process`: which process of the platform, when rootstock serve splits it into processes. */
export type WatchdogEvent = { process?: string } & (
  | { event: "started"; pid: number; restarts: number }
  | { event: "probe-failed"; probe: string; failures: number; error: string }
  | { event: "unresponsive"; pid: number; failures: number }
  | { event: "exited"; pid: number; code: number | null; signal: string | null }
  | { event: "restarting"; reason: "unresponsive" | "exited" | "start-failed"; delayMs: number; restarts: number }
  | { event: "start-failed"; error: string; attempt: number }
  | { event: "gave-up"; error: string }
  | { event: "stopped" }
  | { event: "attributed"; pid: number; tenantId: string; appId: string; deployment?: string; requestId: string; kind: string; runningMs: number; inflight: number }
  | { event: "suspended"; tenantId: string; appId: string; deployment: string; restarts: number }
  | { event: "strike-failed"; tenantId: string; appId: string; error: string }
);

export interface Probe {
  name: string;
  /** Resolves when the process answered as it should; rejects otherwise. */
  run(signal: AbortSignal): Promise<void>;
}

export interface WatchdogHooks {
  /** A process is being replaced: it stopped answering (about to be killed) or exited on its own. */
  retiring?(proc: ChildProcess, why: { reason: "unresponsive" } | { reason: "exited"; code: number | null; signal: string | null }): void;
  /** A process started and answers (the first one, and each one after a restart). */
  started?(proc: ChildProcess): void;
}

export interface Supervised {
  /** The current process. */
  readonly child: ChildProcess;
  readonly restarts: number;
  /** Resolves with the exit code once stopped or given up. */
  readonly done: Promise<number>;
  stop(): Promise<number>;
}

/** One JSON object per line on stderr, so supervisors and log collectors can parse it. */
export function logWatchdog(event: WatchdogEvent): void {
  process.stderr.write(JSON.stringify({ time: new Date().toISOString(), source: "rootstock-watchdog", ...event }) + "\n");
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function kill(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
  await exited;
  clearTimeout(timer);
}

/**
 * Run `start` (spawn a process and wait until it is ready) and keep it running: probe it every
 * intervalMs, restart it after `failures` failed rounds, restart it after it exits.
 */
export async function supervise(o: {
  start: () => Promise<ChildProcess>;
  probes: Probe[];
  options?: Partial<WatchdogOptions>;
  log?: (event: WatchdogEvent) => void;
  hooks?: WatchdogHooks;
}): Promise<Supervised> {
  const opts: WatchdogOptions = { ...DEFAULT_WATCHDOG, ...o.options, backoff: { ...DEFAULT_WATCHDOG.backoff, ...o.options?.backoff } };
  const log = o.log ?? logWatchdog;
  let child = await o.start();
  let restarts = 0;
  let stopping = false;
  let startedAt = Date.now();
  let delay = opts.backoff.initialMs;
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((r) => (resolveDone = r));
  log({ event: "started", pid: child.pid ?? 0, restarts });
  o.hooks?.started?.(child);

  async function restart(reason: "unresponsive" | "exited"): Promise<void> {
    if (Date.now() - startedAt >= opts.backoff.resetAfterMs) delay = opts.backoff.initialMs;
    let attempt = 0;
    let wait = reason === "unresponsive" ? 0 : delay;
    for (;;) {
      if (stopping) return;
      restarts++;
      log({ event: "restarting", reason: attempt === 0 ? reason : "start-failed", delayMs: wait, restarts });
      if (wait > 0) await sleep(wait);
      if (reason === "exited" || attempt > 0) delay = Math.min(delay * 2, opts.backoff.maxMs);
      if (stopping) return;
      try {
        const next = await o.start();
        if (stopping) {
          await kill(next, opts.killGraceMs);
          return;
        }
        child = next;
        startedAt = Date.now();
        watchExit(child);
        log({ event: "started", pid: child.pid ?? 0, restarts });
        o.hooks?.started?.(child);
        return;
      } catch (error) {
        attempt++;
        log({ event: "start-failed", error: message(error), attempt });
        if (attempt >= opts.maxStartFailures) {
          log({ event: "gave-up", error: message(error) });
          stopping = true;
          resolveDone(1);
          return;
        }
        wait = delay;
      }
    }
  }

  let restarting: Promise<void> | undefined;
  /** Processes the watchdog itself killed: their exit is not a crash. */
  const retired = new WeakSet<ChildProcess>();
  function watchExit(proc: ChildProcess): void {
    proc.once("exit", (code, signal) => {
      if (stopping || retired.has(proc)) return;
      log({ event: "exited", pid: proc.pid ?? 0, code, signal });
      o.hooks?.retiring?.(proc, { reason: "exited", code, signal });
      restarting ??= restart("exited").finally(() => (restarting = undefined));
    });
  }
  watchExit(child);

  void (async () => {
    let failed = 0;
    while (!stopping) {
      await sleep(opts.intervalMs);
      if (stopping) break;
      if (restarting) {
        await restarting;
        failed = 0;
        continue;
      }
      const proc = child;
      const errors = await Promise.all(
        o.probes.map(async (probe) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error(`no answer in ${opts.timeoutMs} ms`)), opts.timeoutMs);
          try {
            await Promise.race([
              probe.run(controller.signal),
              new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason))),
            ]);
            return undefined;
          } catch (error) {
            return { probe: probe.name, error: message(error) };
          } finally {
            clearTimeout(timer);
          }
        }),
      );
      if (stopping || proc !== child || restarting) continue;
      const failures = errors.filter((e): e is { probe: string; error: string } => e !== undefined);
      if (failures.length === 0) {
        failed = 0;
        continue;
      }
      failed++;
      for (const f of failures) log({ event: "probe-failed", probe: f.probe, failures: failed, error: f.error });
      if (failed < opts.failures) continue;
      failed = 0;
      log({ event: "unresponsive", pid: proc.pid ?? 0, failures: opts.failures });
      retired.add(proc);
      o.hooks?.retiring?.(proc, { reason: "unresponsive" });
      restarting = (async () => {
        await kill(proc, opts.killGraceMs);
        await restart("unresponsive");
      })().finally(() => (restarting = undefined));
    }
  })();

  return {
    get child() {
      return child;
    },
    get restarts() {
      return restarts;
    },
    done,
    async stop() {
      if (!stopping) {
        stopping = true;
        retired.add(child);
        await kill(child, opts.killGraceMs);
        log({ event: "stopped" });
        resolveDone(0);
      }
      return done;
    },
  };
}
