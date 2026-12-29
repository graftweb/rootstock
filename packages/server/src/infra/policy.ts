import { RootstockError, type Permission, type ResourceDecision } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import type { InfraDeps } from "../internal.js";
import { createAuth } from "../auth/index.js";
import type { AppStateObject, AppStateSnapshot } from "./appstate.js";
import { sharedObjectName, type ResourceType } from "./names.js";
import { appStateObject, kvObject } from "./objects.js";
import { unwrap } from "./result.js";

/*
 * What a binding may do right now. Props fix who is calling; decisions, quotas and grants are
 * read on every call (through a short per-isolate cache), so a change takes effect within
 * CACHE_MS without reloading the app.
 */

export const CACHE_MS = 5000;
/**
 * What an app's undecided storage resources (sql, kv, blob; not shared) get together, as Graft's
 * default app storage. Each gets what its manifest asked for while the asks fit; otherwise an
 * equal share. A host decision with a quota replaces this for that resource.
 */
export const DEFAULT_APP_QUOTA = 100 * 1024 * 1024;
/** A shared resource's quota until the host sets one (PUT /v1/shared/{type}/{name}); it holds for every app that writes. */
export const DEFAULT_SHARED_QUOTA = 100 * 1024 * 1024;

export interface BindingProps {
  tenantId: string;
  appId: string;
  binding: string;
  type: ResourceType;
  /** A shared resource: its name and the access the manifest asked for. */
  shared?: { name: string; access: "r" | "rw" };
  /** The tenant's location hint when the app was loaded, for objects its calls create. */
  location?: string;
  /** Another app's SQL database this binding reads. */
  readFrom?: { appId: string; binding: string };
}

export interface Allowance {
  write: boolean;
  /** Bytes; null for no limit (queues). */
  quota: number | null;
}

const cache = new Map<string, { expires: number; value: Promise<unknown> }>();

export function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expires > now) return hit.value as Promise<T>;
  const value = load();
  cache.set(key, { expires: now + CACHE_MS, value });
  value.catch(() => cache.delete(key));
  if (cache.size > 10_000) for (const [k, v] of cache) if (v.expires <= now) cache.delete(k);
  return value;
}

/** Forget cached state of an app after the admin API changed it in this isolate. */
export function invalidate(tenantId: string, appId: string): void {
  cache.delete(`state:${tenantId}:${appId}`);
  cache.delete(`grant:${tenantId}:${appId}`);
}

/** The quota of a shared resource, kept by the resource itself. */
export function sharedQuota(env: PlatformEnv, tenantId: string, type: "kv" | "blob", name: string): Promise<{ quota: number; set: boolean }> {
  const object = sharedObjectName(tenantId, type, name);
  return cached(`shared-quota:${object}`, async () => {
    const quota = unwrap(await kvObject(env, object).getQuota());
    return quota === undefined ? { quota: DEFAULT_SHARED_QUOTA, set: false } : { quota, set: true };
  });
}

/** Forget a shared resource's cached quota after the admin API changed it in this isolate. */
export function invalidateShared(tenantId: string, type: "kv" | "blob", name: string): void {
  cache.delete(`shared-quota:${sharedObjectName(tenantId, type, name)}`);
}

export function appState(env: PlatformEnv, tenantId: string, appId: string): DurableObjectStub<AppStateObject> {
  return appStateObject(env, tenantId, appId);
}

export function snapshot(env: PlatformEnv, tenantId: string, appId: string): Promise<AppStateSnapshot> {
  return cached(`state:${tenantId}:${appId}`, async () => unwrap(await appState(env, tenantId, appId).snapshot()));
}

export function permissions(env: PlatformEnv, deps: InfraDeps, tenantId: string, appId: string): Promise<Permission[]> {
  return cached(`grant:${tenantId}:${appId}`, () => (deps.auth ?? createAuth(env)).appPermissions(tenantId, appId));
}

/** The grant name of another app's SQL binding: "infra:sql:<app>/<binding>". */
export function readFromResource(appId: string, binding: string): string {
  return "infra:sql:" + appId + "/" + binding;
}

/** Whether a grant lets the app read another app's SQL binding. */
export function readFromGranted(granted: Permission[], appId: string, binding: string): boolean {
  const resource = readFromResource(appId, binding);
  return granted.some((p) => p.resource === resource && (p.access.includes("r") || p.access.includes("*")));
}

/**
 * Why another app's SQL binding cannot be read now, if it cannot: the owner has no active
 * deployment (E_NO_DEPLOYMENT), or its active manifest does not export the binding (E_FORBIDDEN).
 */
export function ownerRefusal(owner: AppStateSnapshot, appId: string, binding: string): RootstockError | undefined {
  if (!owner.installed || !owner.active) return new RootstockError("E_NO_DEPLOYMENT", appId + " has no active deployment", { appId });
  const r = owner.active.resources.find((x) => x.binding === binding && x.type === "sql" && !x.readFrom);
  if (!r?.exports?.length) return new RootstockError("E_FORBIDDEN", appId + " does not export its " + binding + " database", { appId, binding });
  return undefined;
}

/** The access a grant gives to a shared resource, capped by what the manifest asked for. */
export function sharedAccess(granted: Permission[], type: "kv" | "blob", name: string, asked: "r" | "rw"): "r" | "rw" | undefined {
  const resource = `infra:${type}:${name}`;
  const access = new Set(granted.filter((p) => p.resource === resource).flatMap((p) => p.access));
  if (!access.has("r")) return undefined;
  return access.has("w") && asked === "rw" ? "rw" : "r";
}

export function decisionFor(state: AppStateSnapshot, binding: string): ResourceDecision | undefined {
  return state.decisions.find((d) => d.binding === binding);
}

/**
 * The quota in force for an app's own resource: the host's decision; without one, what the
 * manifest asked for, but never more than the default (asking for more needs the host). A shared
 * resource's quota is the resource's own (sharedQuota).
 */
export function quotaFor(state: AppStateSnapshot, binding: string): number {
  const decided = decisionFor(state, binding)?.quota;
  if (decided !== undefined) return decided;
  const undecided = (state.active?.resources ?? []).filter(
    (r) => r.type !== "queue" && !r.shared && !r.readFrom && decisionFor(state, r.binding)?.quota === undefined,
  );
  const share = Math.floor(DEFAULT_APP_QUOTA / Math.max(1, undecided.length));
  const asked = undecided.find((r) => r.binding === binding)?.quota;
  const askedTotal = undecided.reduce((n, r) => (r.quota === undefined || n === Infinity ? Infinity : n + r.quota), 0);
  if (asked !== undefined && askedTotal <= DEFAULT_APP_QUOTA) return asked;
  return asked === undefined ? share : Math.min(asked, share);
}

export async function allowance(env: PlatformEnv, deps: InfraDeps, props: BindingProps): Promise<Allowance> {
  const state = await snapshot(env, props.tenantId, props.appId);
  const decision = decisionFor(state, props.binding);
  if (decision && !decision.granted) {
    throw new RootstockError("E_FORBIDDEN", `the host has not granted ${props.binding}`, { binding: props.binding, reason: decision.reason });
  }
  if (props.readFrom) {
    const { appId, binding } = props.readFrom;
    if (!readFromGranted(await permissions(env, deps, props.tenantId, props.appId), appId, binding)) {
      throw new RootstockError("E_FORBIDDEN", readFromResource(appId, binding) + " is not granted to this app", { binding: props.binding });
    }
    const refusal = ownerRefusal(await snapshot(env, props.tenantId, appId), appId, binding);
    if (refusal) throw new RootstockError(refusal.code, refusal.message, { ...refusal.detail, binding: props.binding });
    return { write: false, quota: null };
  }
  if (!props.shared) return { write: true, quota: props.type === "queue" ? null : quotaFor(state, props.binding) };
  const type = props.type as "kv" | "blob";
  const { quota } = await sharedQuota(env, props.tenantId, type, props.shared.name);
  const access = sharedAccess(await permissions(env, deps, props.tenantId, props.appId), type, props.shared.name, props.shared.access);
  if (!access) {
    throw new RootstockError("E_FORBIDDEN", `infra:${type}:${props.shared.name} is not granted to this app`, { binding: props.binding });
  }
  const capped = decision?.access === "r" ? "r" : access;
  return { write: capped === "rw", quota };
}

export function requireWrite(allow: Allowance, props: BindingProps): void {
  if (!allow.write) {
    throw new RootstockError("E_FORBIDDEN", `${props.binding} is read-only for this app`, { binding: props.binding });
  }
}
