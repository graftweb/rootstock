/*
 * The app runtime: loads app workers with the Worker Loader and runs requests and platform events
 * on them. Exports the platform entrypoints app workers reach: env.RS (PlatformEntrypoint, one stub
 * per request with the principal in its props), global fetch() (EgressEntrypoint) and the events
 * entrypoint infra's schedulers call.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  EVENTS_PATH,
  PRINCIPAL_HEADER,
  REQUEST_ID_HEADER,
  RootstockError,
  encodePrincipal,
  type Deployment,
  type Permission,
  type PlatformEvent,
  type PlatformEventOutcome,
  type Principal,
  type QueueEventResult,
} from "@graftweb/rootstock-protocol";
import { compose } from "../compose.js";
import type { PlatformEnv, WorkerCode } from "../env.js";
import type { ActiveApp, Events, Runtime, RuntimeDeps } from "../internal.js";
import { egressAllowed, isBlockedHost } from "./egress.js";
import { IDENTITY_SHIM, LIMIT_ERROR, META_KEY, SHIM_MODULE, WRAPPER_ENTRYPOINT, WRAPPER_MODULE, wrapperSource } from "./wrapper.js";

/** Wall-clock limit for a request, until the response headers arrive. Both platforms need it: neither enforces cpuMs on loaded workers. */
export const REQUEST_WALL_MS = 30_000;
/** Wall-clock limit for a platform event. */
export const EVENT_WALL_MS = 15 * 60_000;
/** Subrequests per invocation unless the manifest asks for fewer. */
export const DEFAULT_SUBREQUESTS = 50;
/** How long the egress entrypoint trusts a copy of an app's permissions. */
const PERMISSIONS_TTL_MS = 5_000;

export interface PlatformProps {
  tenantId: string;
  appId: string;
  deployment: Pick<Deployment, "id" | "digest" | "version">;
  principal: Principal;
  /** Epoch ms after which the stub refuses calls (a stub kept beyond its request). */
  exp: number;
}

export interface EgressProps {
  tenantId: string;
  appId: string;
}

type Exports = Record<string, (options: { props: unknown }) => Fetcher>;
type Entry = { handle(request: Request, rs: Fetcher): Promise<Response> };

export interface RuntimeOptions {
  /** Source of the binding shim module (export function wrapEnv(env)); infra provides it. */
  bindingsShim?: string;
}

export function createRuntime(env: PlatformEnv, ctx: { exports: Record<string, unknown> }, deps: RuntimeDeps, options: RuntimeOptions = {}): Runtime {
  const exports = ctx.exports as Exports;

  function load(tenantId: string, app: ActiveApp, revision: string) {
    const { deployment, manifest } = app;
    const name = [tenantId, deployment.appId, deployment.id, revision].join("/");
    return env.LOADER.get(name, async (): Promise<WorkerCode> => {
      const appEnv = await deps.infra.appEnv(tenantId, deployment.appId, manifest, ctx);
      return {
        compatibilityDate: manifest.compatibilityDate,
        compatibilityFlags: manifest.compat?.includes("nodejs") ? ["nodejs_compat"] : [],
        mainModule: WRAPPER_MODULE,
        modules: {
          ...app.modules,
          [WRAPPER_MODULE]: wrapperSource(app.mainModule),
          [SHIM_MODULE]: options.bindingsShim ?? IDENTITY_SHIM,
        },
        env: {
          ...appEnv,
          [META_KEY]: { tenantId, appId: deployment.appId, deployment: { id: deployment.id, digest: deployment.digest, version: deployment.version } },
        },
        globalOutbound: exports.EgressEntrypoint!({ props: { tenantId, appId: deployment.appId } satisfies EgressProps }),
        limits: { cpuMs: manifest.limits?.cpuMs, subRequests: manifest.limits?.subrequests ?? DEFAULT_SUBREQUESTS },
      };
    });
  }

  async function invoke(app: ActiveApp, request: Request, principal: Principal, wallMs = REQUEST_WALL_MS): Promise<Response> {
    const tenantId = principal.tenantId;
    const revision = await deps.infra.envRevision(tenantId, app.deployment.appId);
    const worker = load(tenantId, app, revision);
    const headers = new Headers(request.headers);
    headers.set(PRINCIPAL_HEADER, encodePrincipal(principal));
    headers.set(REQUEST_ID_HEADER, principal.requestId);
    const forwarded = new Request(request, { headers });
    const props: PlatformProps = {
      tenantId,
      appId: app.deployment.appId,
      deployment: { id: app.deployment.id, digest: app.deployment.digest, version: app.deployment.version },
      principal,
      exp: Date.now() + 2 * wallMs,
    };
    const rs = exports.PlatformEntrypoint!({ props });
    const entry = worker.getEntrypoint(WRAPPER_ENTRYPOINT) as unknown as Entry;
    try {
      return await withTimeout(entry.handle(forwarded, rs), wallMs);
    } catch (e) {
      // The isolate itself was stopped (CPU, memory, concurrency): the app gets the limit error.
      const message = e instanceof Error ? e.message : String(e);
      if (!(e instanceof RootstockError) && LIMIT_ERROR.test(message)) throw new RootstockError("E_LIMIT_EXCEEDED", "the app's worker exceeded a platform limit", { cause: message });
      throw e;
    }
  }

  return { invoke };
}

/** The runtime's invoke with a longer wall-clock limit, for events. */
async function invokeEvent(m: ReturnType<typeof compose>, app: ActiveApp, request: Request, principal: Principal): Promise<Response> {
  return (m.runtime.invoke as (a: ActiveApp, r: Request, p: Principal, wallMs?: number) => Promise<Response>)(app, request, principal, EVENT_WALL_MS);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RootstockError("E_LIMIT_EXCEEDED", "the app's worker did not answer within " + ms + " ms")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Request headers an app never forwards to another app or to the host: credentials and platform headers. */
export function cleanHeaders(source: Headers): Headers {
  const headers = new Headers();
  for (const [name, value] of source) {
    const lower = name.toLowerCase();
    if (lower.startsWith("rootstock-") || lower === "authorization" || lower === "cookie") continue;
    headers.append(name, value);
  }
  return headers;
}

function errorResponse(e: unknown, requestId?: string): Response {
  const error = e instanceof RootstockError ? e : new RootstockError("E_INTERNAL", e instanceof Error ? e.message : String(e));
  return error.toResponse(requestId);
}

/** env.RS: what an app worker can ask of the platform during one request. */
export class PlatformEntrypoint extends WorkerEntrypoint<PlatformEnv, PlatformProps> {
  private check(): PlatformProps {
    const props = this.ctx.props;
    if (Date.now() > props.exp) throw new RootstockError("E_FORBIDDEN", "env.RS was kept beyond the request it belongs to");
    return props;
  }

  /** Another app's backend, through the same authorization as the gateway. */
  async appFetch(appId: string, request: Request, options: { as?: "app"; userId?: string } = {}): Promise<Response> {
    const requestId = this.ctx.props.principal.requestId;
    try {
      const props = this.check();
      const m = compose(this.env, this.ctx);
      const url = new URL(request.url);
      if (url.pathname.startsWith(EVENTS_PATH)) throw new RootstockError("E_NOT_FOUND", "platform event paths are not reachable from apps");
      const target = await m.control.active(props.tenantId, appId);
      if (!target) throw new RootstockError("E_NO_DEPLOYMENT", "the app " + appId + " has no active deployment");
      const principal = await m.auth.delegate(props.principal, { tenantId: props.tenantId, appId: props.appId }, { appId, manifest: target.manifest }, options);
      const forwarded = new Request(new URL(url.pathname + url.search, this.env.ROOTSTOCK_URL), {
        method: request.method,
        headers: cleanHeaders(request.headers),
        body: request.body,
      });
      return await m.runtime.invoke(target, forwarded, { ...principal, requestId });
    } catch (e) {
      return errorResponse(e, requestId);
    }
  }

  /** The host backend, with a short-lived token (aud "host"). */
  async hostFetch(request: Request, options: { as?: "app"; userId?: string } = {}): Promise<Response> {
    const requestId = this.ctx.props.principal.requestId;
    try {
      const props = this.check();
      const m = compose(this.env, this.ctx);
      const { token, url } = await m.auth.hostToken(props.principal, { tenantId: props.tenantId, appId: props.appId }, options);
      const source = new URL(request.url);
      const headers = cleanHeaders(request.headers);
      headers.set("Authorization", "Bearer " + token);
      headers.set(REQUEST_ID_HEADER, requestId);
      return await fetch(url.replace(/\/+$/, "") + source.pathname + source.search, { method: request.method, headers, body: request.body });
    } catch (e) {
      return errorResponse(e, requestId);
    }
  }
}

const permissionCache = new Map<string, { at: number; value: Permission[] }>();

/** Global fetch() of app workers. */
export class EgressEntrypoint extends WorkerEntrypoint<PlatformEnv, EgressProps> {
  override async fetch(request: Request): Promise<Response> {
    const { tenantId, appId } = this.ctx.props;
    const url = new URL(request.url);
    const deny = (message: string) => new RootstockError("E_EGRESS_DENIED", message, { origin: url.origin }).toResponse();
    if (isBlockedHost(url)) return deny("outbound fetch to " + url.host + " is never allowed");
    const key = tenantId + "/" + appId;
    let hit = permissionCache.get(key);
    if (!hit || Date.now() - hit.at > PERMISSIONS_TTL_MS) {
      hit = { at: Date.now(), value: await compose(this.env, this.ctx).auth.appPermissions(tenantId, appId) };
      permissionCache.set(key, hit);
    }
    if (!egressAllowed(hit.value, url.origin)) return deny("outbound fetch to " + url.origin + " is not granted");
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) if (name.toLowerCase().startsWith("rootstock-")) headers.delete(name);
    const outbound = new Request(request, { headers });
    return this.env.PUBLIC_NET ? this.env.PUBLIC_NET.fetch(outbound) : fetch(outbound);
  }
}

/** Platform events into app workers; infra's schedulers call it through ctx.exports. */
export class EventsEntrypoint extends WorkerEntrypoint<PlatformEnv> implements Events {
  async deliver(tenantId: string, appId: string, event: PlatformEvent): Promise<PlatformEventOutcome> {
    try {
      const m = compose(this.env, this.ctx);
      const app = await m.control.active(tenantId, appId);
      if (!app) return { status: 0, error: "the app has no active deployment" };
      const principal = m.auth.appPrincipal(tenantId, appId, crypto.randomUUID());
      const request = new Request(new URL(EVENTS_PATH + event.type, this.env.ROOTSTOCK_URL), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event.event),
      });
      const res = await invokeEvent(m, app, request, principal);
      const outcome: PlatformEventOutcome = { status: res.status };
      if (event.type === "queue") {
        const text = await res.text();
        try {
          if (text) outcome.result = JSON.parse(text) as QueueEventResult;
        } catch {
          // Not JSON: the status alone decides.
        }
      } else await res.body?.cancel();
      return outcome;
    } catch (e) {
      return { status: 0, error: e instanceof Error ? e.message : String(e) };
    }
  }
}
