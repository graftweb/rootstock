/*
 * Every Durable Object stub the platform uses comes from objectStub(). In one process (Cloudflare,
 * rootstock serve --single-process) that is the namespace binding's own stub. When rootstock serve
 * splits the platform into processes, a process holds only some namespaces; ROOTSTOCK_OBJECTS maps
 * each of the others to a service binding of the process that holds it, and the stub forwards each
 * method call there (StateEntrypoint.call, state.ts). Durable Object stubs cannot cross processes,
 * so calls are forwarded by name: arguments and results are what RPC carries anyway (structured
 * data, byte arrays, streams).
 */
import { RootstockError } from "@graftweb/rootstock-protocol";
import type { DurableObjectBinding, PlatformEnv } from "./env.js";

/** What a state process exposes to the others (StateEntrypoint). */
export interface ObjectCalls {
  call(binding: DurableObjectBinding, name: string, method: string, args: unknown[]): Promise<unknown>;
}

const remoteMaps = new Map<string, Partial<Record<DurableObjectBinding, string>>>();

/** ROOTSTOCK_OBJECTS: which service binding holds each namespace this process does not. */
export function remoteObjects(env: Pick<PlatformEnv, "ROOTSTOCK_OBJECTS">): Partial<Record<DurableObjectBinding, string>> {
  const raw = env.ROOTSTOCK_OBJECTS;
  if (!raw) return {};
  let map = remoteMaps.get(raw);
  if (!map) {
    map = JSON.parse(raw) as Partial<Record<DurableObjectBinding, string>>;
    remoteMaps.set(raw, map);
  }
  return map;
}

/** Whether this process can reach a namespace at all, here or in another process. */
export function hasObjects(env: Pick<PlatformEnv, "ROOTSTOCK_OBJECTS"> & Partial<Record<DurableObjectBinding, unknown>>, binding: DurableObjectBinding): boolean {
  return env[binding] !== undefined || remoteObjects(env)[binding] !== undefined;
}

/*
 * Tenants' location hints, as this isolate last heard them (registration, the registry's pointers): an
 * object is created where the first stub that reaches it says, so objectStub() passes the hint of the
 * tenant the object belongs to. Cloudflare uses it only when it creates the object; workerd ignores it.
 */
const LOCATION_TTL_MS = 60_000;
const locations = new Map<string, { hint?: string; at: number }>();

export function rememberLocation(tenantId: string, hint: string | undefined): void {
  locations.set(tenantId, { ...(hint !== undefined ? { hint } : {}), at: Date.now() });
}

/** The tenant's location hint as this isolate knows it. */
export function locationOf(tenantId: string): string | undefined {
  return locations.get(tenantId)?.hint;
}

/** Whether this isolate heard the tenant's location within the last minute. */
export function knowsLocation(tenantId: string): boolean {
  const l = locations.get(tenantId);
  return l !== undefined && Date.now() - l.at < LOCATION_TTL_MS;
}

/** The tenant an object belongs to, from its name: the registry and auth state are named by the tenant, the others "<kind>:<tenant>:…". */
function tenantOf(binding: DurableObjectBinding, name: string): string | undefined {
  if (binding === "RATELIMIT") return undefined;
  if (binding === "AUTH" || binding === "REGISTRY") return name;
  return name.split(":")[1];
}

/** The stub of the object `name` of a namespace, wherever it lives. */
export function objectStub<T extends Rpc.DurableObjectBranded | undefined>(env: PlatformEnv, binding: DurableObjectBinding, name: string): DurableObjectStub<T> {
  const ns = env[binding] as DurableObjectNamespace<T> | undefined;
  if (ns) {
    const tenantId = tenantOf(binding, name);
    const hint = tenantId !== undefined ? locations.get(tenantId)?.hint : undefined;
    return hint !== undefined ? ns.get(ns.idFromName(name), { locationHint: hint as DurableObjectLocationHint }) : ns.get(ns.idFromName(name));
  }
  const service = remoteObjects(env)[binding];
  const target = service ? ((env as unknown as Record<string, ObjectCalls | undefined>)[service]) : undefined;
  if (!target) throw new RootstockError("E_INTERNAL", "this process has no " + binding + " objects");
  return remoteStub(target, binding, name) as DurableObjectStub<T>;
}

/** A stand-in for a stub: each method call goes to the process that holds the object. */
export function remoteStub(target: ObjectCalls, binding: DurableObjectBinding, name: string): unknown {
  return new Proxy(
    {},
    {
      get(_t, method) {
        // Not a thenable, so that resolving a promise with a stub does not call the object.
        if (typeof method !== "string" || method === "then") return undefined;
        return (...args: unknown[]) => target.call(binding, name, method, args);
      },
    },
  );
}

/** The tenant and app an object belongs to, from its name (infra/names.ts, observe), when it has one. */
export function objectOwner(name: string): { tenantId: string; appId: string } | undefined {
  const m = /^(?:app|appstate|logs):([^:]+):([^:]+)(?::|$)/.exec(name);
  return m ? { tenantId: m[1]!, appId: m[2]! } : undefined;
}
