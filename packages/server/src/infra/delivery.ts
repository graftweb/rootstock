import type { PlatformEvent, PlatformEventOutcome } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { EVENTS_ENTRYPOINT, type Events } from "../internal.js";

/*
 * Platform events (scheduled runs, queue batches) into an app, from the object that drives them.
 * They go through the runtime's events entrypoint: this worker's own, or, when rootstock serve
 * splits the platform into processes, the worker processes' (ROOTSTOCK_EVENTS), in turn.
 */

function targets(env: PlatformEnv, ctx: DurableObjectState): Events[] {
  if (env.ROOTSTOCK_EVENTS) {
    const names = JSON.parse(env.ROOTSTOCK_EVENTS) as string[];
    return names.map((n) => (env as unknown as Record<string, Events | undefined>)[n]).filter((e): e is Events => e !== undefined);
  }
  const own = (ctx.exports as unknown as Record<string, Events | undefined>)[EVENTS_ENTRYPOINT];
  return own ? [own] : [];
}

// Isolate state: the worker process the next delivery starts with.
let next = 0;

/** Deliver an event; a target that cannot be reached (its process restarting) passes it on to the next. Never throws. */
export async function deliverEvent(env: PlatformEnv, ctx: DurableObjectState, tenantId: string, appId: string, event: PlatformEvent, timeoutMs: number): Promise<PlatformEventOutcome> {
  const all = targets(env, ctx);
  if (all.length === 0) return { status: 0, error: "the runtime has no events entrypoint" };
  const first = next++ % all.length;
  const attempt = async (): Promise<PlatformEventOutcome> => {
    let failure: unknown;
    for (let i = 0; i < all.length; i++) {
      try {
        return await all[(first + i) % all.length]!.deliver(tenantId, appId, event);
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      attempt(),
      new Promise<PlatformEventOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ status: 0, error: "timeout" }), timeoutMs);
      }),
    ]);
  } catch (error) {
    return { status: 0, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
