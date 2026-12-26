/*
 * The entrypoint of a state process of rootstock serve: it holds some of the platform's Durable
 * Object namespaces and runs the method calls the other processes forward to them (objects.ts).
 * Reached only over a Unix socket in the data directory, never from the network or from apps.
 *
 *   call(binding, name, method, args)   a method of the object `name` of a namespace held here
 *   GET /health                          the watchdog's probe: answers once an object of each
 *                                        namespace held here has answered
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { RootstockError } from "@graftweb/rootstock-protocol";
import type { DurableObjectBinding, PlatformEnv } from "./env.js";
import { objectOwner } from "./objects.js";
import { INFLIGHT_SOURCE } from "./runtime/index.js";

/** Objects the health check calls; no tenant or app object can have these names. */
export const HEALTH_OBJECT = "__rootstock_health";

/** A cheap read on each namespace, for the health check. */
const PINGS: Partial<Record<DurableObjectBinding, (stub: Record<string, (...args: unknown[]) => Promise<unknown>>) => Promise<unknown>>> = {
  REGISTRY: (s) => s.known!("__health"),
  SQL: (s) => s.usage!(),
};

// Calls of this isolate, numbered for the in-flight log. (No random values at global scope.)
let isolateId: string | undefined;
let calls = 0;

export class StateEntrypoint extends WorkerEntrypoint<PlatformEnv> {
  private namespace(binding: string): DurableObjectNamespace {
    const ns = (this.env as unknown as Record<string, unknown>)[binding];
    if (typeof binding !== "string" || !/^[A-Z]+$/.test(binding) || !ns || typeof (ns as DurableObjectNamespace).idFromName !== "function") {
      throw new RootstockError("E_INTERNAL", "this process holds no " + String(binding) + " objects");
    }
    return ns as DurableObjectNamespace;
  }

  async call(binding: DurableObjectBinding, name: string, method: string, args: unknown[]): Promise<unknown> {
    const ns = this.namespace(binding);
    if (typeof name !== "string" || typeof method !== "string" || method.startsWith("_") || method === "constructor" || !Array.isArray(args)) {
      throw new RootstockError("E_INTERNAL", "not a forwardable call");
    }
    const stub = ns.get(ns.idFromName(name)) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const done = this.env.ROOTSTOCK_INFLIGHT_LOG === "stdout" ? inflight(binding, name, method) : undefined;
    try {
      return await stub[method]!(...args);
    } finally {
      done?.();
    }
  }

  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/health") return new Response("not found", { status: 404 });
    for (const [binding, ping] of Object.entries(PINGS) as [DurableObjectBinding, NonNullable<(typeof PINGS)[DurableObjectBinding]>][]) {
      const ns = (this.env as unknown as Record<string, DurableObjectNamespace | undefined>)[binding];
      if (ns) await ping(ns.get(ns.idFromName(HEALTH_OBJECT)) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>);
    }
    return Response.json({ ok: true });
  }
}

/** Like the runtime's in-flight log, per forwarded call: a query that never ends is blamed on its object's app. */
function inflight(binding: string, name: string, method: string): () => void {
  isolateId ??= crypto.randomUUID().slice(0, 8);
  const id = isolateId + "-" + ++calls;
  const owner = objectOwner(name);
  console.log(JSON.stringify({ source: INFLIGHT_SOURCE, phase: "start", id, ...(owner ?? {}), kind: binding.toLowerCase() + "." + method }));
  return () => console.log(JSON.stringify({ source: INFLIGHT_SOURCE, phase: "end", id }));
}
