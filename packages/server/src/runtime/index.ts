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
  parseAppAuditEntry,
  type AuditActor,
  type Deployment,
  type ErrorBody,
  type Permission,
  type PlatformEvent,
  type PlatformEventOutcome,
  type Principal,
  type QueueEventResult,
} from "@graftweb/rootstock-protocol";
import { compose } from "../compose.js";
import { createLimiter } from "../ratelimit.js";
import { objectStub } from "../objects.js";
import type { NewAuditEntry, RegistryObject } from "../control/registry.js";
import type { PlatformEnv, WorkerCode } from "../env.js";
import { EVENT_WALL_MS, type ActiveApp, type Control, type Events, type Runtime, type RuntimeDeps } from "../internal.js";
import { consoleEntries, countedBody, type Counters, type NewLogEntry, type Observe } from "../observe/index.js";
import { egressAllowed, isBlockedHost } from "./egress.js";
import { outboundFetch } from "../outbound.js";
import { IDENTITY_SHIM, LIMIT_ERROR, LIMIT_HEADER, META_KEY, PLATFORM_WAIT_HEADER, SHIM_MODULE, TIMING_HEADER, WRAPPER_COMPAT_FLAG, WRAPPER_ENTRYPOINT, WRAPPER_MODULE, wrapperSource } from "./wrapper.js";

/** Wall-clock limit for a request, until the response headers arrive. Both platforms need it: neither enforces cpuMs on loaded workers. */
export const REQUEST_WALL_MS = 30_000;
export { EVENT_WALL_MS } from "../internal.js";
/**
 * Subrequests per invocation unless the manifest says otherwise. Binding calls count (on Cloudflare and in
 * the wrapper's own count), so this leaves room for a request that reads and writes a few hundred keys.
 */
export const DEFAULT_SUBREQUESTS = 1000;
/** Wall-clock limit for the smoke check of a new deployment (the health event), loading included. */
export const HEALTH_WALL_MS = 10_000;
export const SERVER_TIMING_HEADER = "Server-Timing";
/** The source field of the lines ROOTSTOCK_INFLIGHT_LOG writes (the watchdog of rootstock serve reads them). */
export const INFLIGHT_SOURCE = "rootstock-inflight";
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
type Entry = {
  ready(): Promise<boolean>;
  handle(request: Request, rs: Fetcher, budgetMs: number): Promise<Response>;
  event(type: PlatformEvent["type"], body: unknown, principal: Principal, rs: Fetcher, budgetMs: number): Promise<Response>;
};

/** An invocation's worker: name is its loader name; probe: it runs as a probe of a suspended app. */
interface Started {
  entry: Entry;
  rs: Fetcher;
  name: string;
  probe: boolean;
}

/** An App → App call answers this long before its caller's wall clock ends, so that the slow one is the one that times out. */
export const CALLEE_MARGIN_MS = 1000;
/** A wall clock shorter than this (a callee's, cut short by its caller's) counts no timeout strike. */
export const MIN_COUNTED_WALL_MS = 10_000;
/** How much longer than its wall clock a probe holds its place, if it never reports. */
const PROBE_LEASE_MARGIN_MS = 30_000;
/** Workers this isolate has loaded (by loader name): their loading is behind them. */
const warmed = new Set<string>();
const MAX_WARMED = 1000;

/** Who made a request, for the circuit breaker's cap per caller. */
export function callerOf(p: Principal): string {
  if (p.kind === "anonymous") return "anonymous";
  if (p.userId) return "user:" + p.userId;
  if (p.appId) return "app:" + p.appId;
  return p.kind;
}

/** The runtime with what only the platform's own entrypoints use. */
export interface PlatformRuntime extends Runtime {
  /** A platform event into an app worker, by RPC: never reachable as an HTTP path. */
  deliver(app: ActiveApp, event: PlatformEvent, principal: Principal): Promise<Response>;
}

export interface RuntimeOptions {
  /** Source of the binding shim module (export function wrapEnv(env)); infra provides it. */
  bindingsShim?: string;
}

export function createRuntime(env: PlatformEnv, ctx: { exports: Record<string, unknown> }, deps: RuntimeDeps, options: RuntimeOptions = {}): PlatformRuntime {
  const exports = ctx.exports as Exports;

  function load(tenantId: string, app: ActiveApp, revision: string) {
    const { deployment, manifest } = app;
    const name = [tenantId, deployment.appId, deployment.id, revision].join("/");
    const subrequests = manifest.limits?.subrequests ?? DEFAULT_SUBREQUESTS;
    return env.LOADER.get(name, async (): Promise<WorkerCode> => {
      const appEnv = await deps.infra.appEnv(tenantId, deployment.appId, manifest, ctx);
      return {
        compatibilityDate: manifest.compatibilityDate,
        compatibilityFlags: manifest.compat?.includes("nodejs") ? ["nodejs_compat", WRAPPER_COMPAT_FLAG] : [WRAPPER_COMPAT_FLAG],
        mainModule: WRAPPER_MODULE,
        modules: {
          ...app.modules,
          [WRAPPER_MODULE]: wrapperSource(app.mainModule),
          [SHIM_MODULE]: options.bindingsShim ?? IDENTITY_SHIM,
        },
        env: {
          ...appEnv,
          [META_KEY]: {
            tenantId,
            appId: deployment.appId,
            deployment: { id: deployment.id, digest: deployment.digest, version: deployment.version },
            // Values of these env keys are masked in what the worker logs.
            secrets: (manifest.secrets ?? []).map((s) => s.name),
            subrequests,
          },
        },
        globalOutbound: exports.EgressEntrypoint!({ props: { tenantId, appId: deployment.appId } satisfies EgressProps }),
        limits: { cpuMs: manifest.limits?.cpuMs, subRequests: subrequests },
      };
    });
  }

  /** The worker of an invocation; a suspended app runs only as a probe, once its cooldown is over. */
  async function start(app: ActiveApp, principal: Principal, wallMs: number): Promise<Started> {
    const tenantId = principal.tenantId;
    let probe = false;
    const s = app.suspended;
    if (s) {
      const ticket = s.retryAt !== null && Date.now() >= s.retryAt ? await deps.control.probe(tenantId, app.deployment.appId, app.deployment.id, principal.requestId, wallMs + PROBE_LEASE_MARGIN_MS) : { allowed: false, suspension: s };
      if (!ticket.allowed) {
        const now = ticket.suspension ?? s;
        throw new RootstockError("E_APP_SUSPENDED", "the app is suspended after repeated failures; redeploy or resume it" + (now.retryAt !== null ? ", or wait for its probes" : ""), {
          appId: app.deployment.appId,
          suspendedAt: now.suspendedAt,
          reason: now.reason,
          level: now.level,
          retryAt: now.retryAt,
        });
      }
      probe = ticket.probe === true;
    }
    const revision = await deps.infra.envRevision(tenantId, app.deployment.appId);
    const name = [tenantId, app.deployment.appId, app.deployment.id, revision].join("/");
    const worker = load(tenantId, app, revision);
    const props: PlatformProps = {
      tenantId,
      appId: app.deployment.appId,
      deployment: { id: app.deployment.id, digest: app.deployment.digest, version: app.deployment.version },
      principal,
      // The stub dies with the request's time budget: kept beyond it, it cannot act for the caller.
      exp: Date.now() + wallMs,
    };
    return { entry: worker.getEntrypoint(WRAPPER_ENTRYPOINT) as unknown as Entry, rs: exports.PlatformEntrypoint!({ props }), name, probe };
  }

  /**
   * One invocation of an app worker, bounded by the wall clock. Timeouts and platform limits of the
   * app's own making count against its circuit breaker; loading the worker, waiting on the platform
   * (the wrapper says so) and limit errors of platform calls do not. A probe of a suspended app
   * reports whether it passed. With ROOTSTOCK_INFLIGHT_LOG its start and end are logged.
   */
  async function run(app: ActiveApp, principal: Principal, kind: string, started: Started, call: (budgetMs: number) => Promise<Response>, wallMs: number, timing = false): Promise<Response> {
    const tenantId = principal.tenantId;
    const appId = app.deployment.appId;
    // Requests count at most perCaller strikes per caller; events are the app's own.
    const caller = kind === "request" ? callerOf(principal) : undefined;
    let struck = false;
    let counted = true;
    const strike = (k: "timeout" | "limit", cause: string) => {
      struck = true;
      return deps.control.strike(tenantId, appId, { kind: k, deployment: app.deployment.id, requestId: principal.requestId, cause, ...(caller ? { caller } : {}) });
    };
    const done = env.ROOTSTOCK_INFLIGHT_LOG === "stdout" ? inflight(tenantId, appId, app.deployment.id, principal.requestId, kind) : undefined;
    try {
      if (!warmed.has(started.name)) {
        // Loading is not the wall clock's business: a cold start under load is no fault of the app.
        counted = false;
        await withTimeout(started.entry.ready(), wallMs, "the app's worker did not load within " + wallMs + " ms");
        if (warmed.size >= MAX_WARMED) warmed.clear();
        warmed.add(started.name);
        counted = true;
      }
      const called = Date.now();
      const res = await withTimeout(call(wallMs), wallMs);
      if (res.headers.has(PLATFORM_WAIT_HEADER)) {
        // The wall clock ran out while the app waited on the platform.
        await res.body?.cancel();
        counted = false;
        throw new RootstockError("E_LIMIT_EXCEEDED", "the app's worker did not answer within " + wallMs + " ms");
      }
      // The wrapper caught a limit error the app's code saw.
      if (res.headers.has(LIMIT_HEADER)) {
        const out = new Response(res.body, res);
        out.headers.delete(LIMIT_HEADER);
        await strike("limit", res.headers.get(LIMIT_HEADER) ?? "");
        return withServerTiming(out, Date.now() - called, timing);
      }
      return withServerTiming(res, Date.now() - called, timing);
    } catch (e) {
      if (!counted) throw e;
      if (e instanceof RootstockError && e.code === "E_LIMIT_EXCEEDED") {
        // A wall clock cut short by a caller's own (App → App) is the caller's business.
        if (wallMs >= MIN_COUNTED_WALL_MS) await strike("timeout", e.message);
        else counted = false;
        throw e;
      }
      // The isolate itself was stopped (CPU, memory, concurrency): the app gets the limit error.
      const message = e instanceof Error ? e.message : String(e);
      if (!(e instanceof RootstockError) && LIMIT_ERROR.test(message)) {
        await strike("limit", message);
        throw new RootstockError("E_LIMIT_EXCEEDED", "the app's worker exceeded a platform limit", { cause: message });
      }
      throw e;
    } finally {
      done?.();
      // A probe passes without a strike; one stopped before the app's own work neither passes nor fails.
      if (started.probe) await deps.control.probeDone(tenantId, appId, principal.requestId, counted && !struck);
    }
  }

  /** With timing (the gateway's requests), the response carries Server-Timing entries for the app and its binding calls. */
  async function invoke(app: ActiveApp, request: Request, from: Principal, wallMs = REQUEST_WALL_MS, timing = false): Promise<Response> {
    const principal: Principal = { ...from, target: app.deployment.appId };
    const started = await start(app, principal, wallMs);
    const headers = new Headers(request.headers);
    headers.set(PRINCIPAL_HEADER, encodePrincipal(principal));
    headers.set(REQUEST_ID_HEADER, principal.requestId);
    return run(app, principal, "request", started, (budgetMs) => started.entry.handle(new Request(request, { headers }), started.rs, budgetMs), wallMs, timing);
  }

  async function deliver(app: ActiveApp, event: PlatformEvent, from: Principal): Promise<Response> {
    const principal: Principal = { ...from, target: app.deployment.appId };
    const wallMs = event.type === "health" ? HEALTH_WALL_MS : EVENT_WALL_MS;
    // Loading counts towards the smoke check's time: a module that hangs at its top level fails it.
    return withTimeout(
      (async () => {
        const started = await start(app, principal, wallMs);
        return run(app, principal, event.type, started, (budgetMs) => started.entry.event(event.type, event.event, principal, started.rs, budgetMs), wallMs);
      })(),
      wallMs,
    );
  }

  return { invoke, deliver };
}

/**
 * The wrapper's count of binding calls, off the response; with timing, as Server-Timing entries after the
 * app's own: rs-app (from the call to the app's headers, its loading excluded), then rs-<kind> per binding kind
 * (their durations added up, desc the number of calls).
 */
function withServerTiming(res: Response, appMs: number, timing: boolean): Response {
  const bindings = res.headers.get(TIMING_HEADER);
  if (bindings === null && !timing) return res;
  const out = new Response(res.body, res);
  out.headers.delete(TIMING_HEADER);
  if (timing) out.headers.append(SERVER_TIMING_HEADER, ["rs-app;dur=" + appMs, ...(bindings ? bindings.split(", ").map((e) => "rs-" + e) : [])].join(", "));
  return out;
}

// Invocations of this isolate, numbered: request ids repeat along App → App calls. (No random values at global scope.)
let isolateId: string | undefined;
let invocations = 0;

/**
 * Log the start of an invocation on stdout; the returned function logs its end. A busy loop or an
 * endless query holds up a workerd process before the end line, so the last invocations without
 * one tell the watchdog which app to blame for the restart.
 */
function inflight(tenantId: string, appId: string, deployment: string, requestId: string, kind: string): () => void {
  isolateId ??= crypto.randomUUID().slice(0, 8);
  const id = isolateId + "-" + ++invocations;
  console.log(JSON.stringify({ source: INFLIGHT_SOURCE, phase: "start", id, tenantId, appId, deployment, requestId, kind }));
  return () => console.log(JSON.stringify({ source: INFLIGHT_SOURCE, phase: "end", id }));
}

/** Invoke an app; when it is a canary, count the outcome (a 5xx or an exception is a failure) after the response. */
export async function invokeCounted(
  ctx: { waitUntil(p: Promise<unknown>): void },
  control: Pick<Control, "canaryOutcome">,
  tenantId: string,
  app: ActiveApp,
  call: () => Promise<Response>,
): Promise<Response> {
  if (!app.canary) return call();
  const count = (failed: boolean) => ctx.waitUntil(control.canaryOutcome(tenantId, app.deployment.appId, app.deployment.id, failed));
  try {
    const res = await call();
    count(res.status >= 500);
    return res;
  } catch (e) {
    count(true);
    throw e;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message = "the app's worker did not answer within " + ms + " ms"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RootstockError("E_LIMIT_EXCEEDED", message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * The URL an app worker sees for a path: the gateway's origin with exactly this path. Built by
 * assignment, so a path such as "//host/x" stays a path and cannot change the host. Platform event
 * paths are refused, and so are look-alikes (repeated slashes, encoded "/" or "_") that an app's own
 * router might normalize into one.
 */
export function appRequestUrl(base: string, pathname: string, search: string): URL {
  const url = new URL(base);
  url.pathname = pathname;
  url.search = search;
  const folded = url.pathname.replace(/%2f/gi, "/").replace(/%5f/gi, "_").replace(/\/{2,}/g, "/");
  if (folded.startsWith(EVENTS_PATH)) throw new RootstockError("E_NOT_FOUND", "platform event paths are not reachable by requests");
  return url;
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
    if (Date.now() > props.exp) throw new RootstockError("E_CONTEXT_EXPIRED", "env.RS was used after its invocation's wall clock ended", { expiredAt: props.exp });
    return props;
  }

  /** Another app's backend, through the same authorization as the gateway. */
  async appFetch(appId: string, request: Request, options: { as?: "app"; userId?: string } = {}): Promise<Response> {
    const requestId = this.ctx.props.principal.requestId;
    const started = Date.now();
    // Set once the target app is known: the call goes into its log.
    let served: { observe: Observe; entry: Extract<NewLogEntry, { type: "request" }> } | undefined;
    let response: Response;
    try {
      const props = this.check();
      const m = compose(this.env, this.ctx);
      const url = new URL(request.url);
      const target = appRequestUrl(this.env.ROOTSTOCK_URL, url.pathname, url.search);
      const app = await m.control.active(props.tenantId, appId, { split: true });
      if (!app) {
        if (!(await m.control.exists(props.tenantId, appId))) throw new RootstockError("E_NOT_FOUND", "no app " + appId + " in this tenant");
        throw new RootstockError("E_NO_DEPLOYMENT", "the app " + appId + " has no active deployment");
      }
      served = {
        observe: m.observe,
        entry: { type: "request", occurredAt: started, requestId, deployment: app.deployment.id, method: request.method, path: url.pathname, status: 0, wallMs: 0, callerApp: props.appId },
      };
      const principal = await m.auth.delegate(props.principal, { tenantId: props.tenantId, appId: props.appId }, { appId, manifest: app.manifest }, options);
      served.entry.principal = principal.kind;
      await createLimiter(this.env).app(props.tenantId, appId, principal, undefined, app.rateLimits);
      const forwarded = new Request(target, {
        method: request.method,
        headers: cleanHeaders(request.headers),
        body: request.body,
      });
      // Within what is left of the caller's wall clock.
      const wallMs = Math.min(REQUEST_WALL_MS, props.exp - Date.now() - CALLEE_MARGIN_MS);
      if (wallMs <= 0) throw new RootstockError("E_LIMIT_EXCEEDED", "the caller's wall clock leaves no time for " + appId);
      response = await invokeCounted(this.ctx, m.control, props.tenantId, app, () => m.runtime.invoke(app, forwarded, { ...principal, requestId }, wallMs));
    } catch (e) {
      if (served && e instanceof RootstockError) served.entry.code = e.code;
      response = errorResponse(e, requestId);
    }
    if (served) {
      served.entry.status = response.status;
      served.entry.wallMs = Date.now() - started;
      served.observe.record(this.ctx, this.ctx.props.tenantId, appId, [served.entry]);
    }
    return response;
  }

  /** What the app's worker logged (the wrapper sends it after each request): into the app's own log. */
  async log(entries: unknown): Promise<void> {
    const { tenantId, appId, deployment } = this.ctx.props;
    compose(this.env, this.ctx).observe.record(this.ctx, tenantId, appId, consoleEntries(entries, deployment.id));
  }

  /**
   * env.RS.audit: append the app's entry to the tenant's audit log, as the app and the principal it serves.
   * Resolves to null, or to the error for the wrapper to throw (an RPC loses a RootstockError's code).
   */
  async audit(input: unknown): Promise<{ status: number; body: ErrorBody } | null> {
    const requestId = this.ctx.props.principal.requestId;
    try {
      const { tenantId, appId, principal } = this.check();
      const entry = parseAppAuditEntry(input);
      await createLimiter(this.env).audit(tenantId, appId, principal);
      const actor: AuditActor = { kind: "app", appId, principal: principal.kind };
      if (principal.userId !== undefined) actor.userId = principal.userId;
      if (principal.chain?.length) actor.chain = [...principal.chain];
      const record: NewAuditEntry = { occurredAt: Date.now(), action: entry.action, actor, appId, requestId };
      if (entry.target !== undefined) record.target = entry.target;
      if (entry.detail !== undefined) record.detail = entry.detail;
      try {
        await objectStub<RegistryObject>(this.env, "REGISTRY", tenantId).appendAudit(record);
      } catch (e) {
        throw new RootstockError("E_INTERNAL", "the audit entry could not be written", { cause: String(e) });
      }
      return null;
    } catch (e) {
      const error = e instanceof RootstockError ? e : new RootstockError("E_INTERNAL", e instanceof Error ? e.message : String(e));
      return { status: error.status, body: error.toBody(requestId) };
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
      // Never follow a redirect: it would carry the bearer token to wherever it points. The app gets the 3xx.
      return await outboundFetch(this.env)(url.replace(/\/+$/, "") + source.pathname + source.search, { method: request.method, headers, body: request.body, redirect: "manual" });
    } catch (e) {
      return errorResponse(e, requestId);
    }
  }
}

const permissionCache = new Map<string, { at: number; value: Permission[] }>();

/** Redirects egress follows for an app, each checked like the first request. */
export const MAX_REDIRECTS = 5;

/** Global fetch() of app workers. */
export class EgressEntrypoint extends WorkerEntrypoint<PlatformEnv, EgressProps> {
  private async permissions(): Promise<Permission[]> {
    const { tenantId, appId } = this.ctx.props;
    const key = tenantId + "/" + appId;
    let hit = permissionCache.get(key);
    if (!hit || Date.now() - hit.at > PERMISSIONS_TTL_MS) {
      hit = { at: Date.now(), value: await compose(this.env, this.ctx).auth.appPermissions(tenantId, appId) };
      permissionCache.set(key, hit);
    }
    return hit.value;
  }

  override async fetch(request: Request): Promise<Response> {
    const network = this.env.PUBLIC_NET ?? (this.env.ROOTSTOCK_EGRESS === "direct" ? { fetch: (r: Request) => outboundFetch(this.env)(r) } : undefined);
    const deny = (url: URL, message: string) => new RootstockError("E_EGRESS_DENIED", message, { origin: url.origin }).toResponse();
    if (!network) return deny(new URL(request.url), "this platform has no public network for egress (PUBLIC_NET)");
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) if (name.toLowerCase().startsWith("rootstock-")) headers.delete(name);
    const follow = request.redirect === "follow";
    let method = request.method;
    let body: ReadableStream | null = request.body;
    let url = new URL(request.url);
    for (let hop = 0; ; hop++) {
      if (isBlockedHost(url)) return deny(url, "outbound fetch to " + url.host + " is never allowed");
      if (!egressAllowed(await this.permissions(), url.origin)) return deny(url, "outbound fetch to " + url.origin + " is not granted");
      // Redirects are followed here, one checked hop at a time, never by the network.
      const meter = (counters: Counters) => compose(this.env, this.ctx).observe.count(this.ctx, this.ctx.props.tenantId, this.ctx.props.appId, counters);
      meter({ egressRequests: 1 });
      const sent = body ? countedBody(body, (bytes) => meter({ egressBytes: bytes })) : null;
      const got = await network.fetch(new Request(url, { method, headers, body: sent, redirect: "manual" }));
      const res = got.body && ![101, 204, 205, 304].includes(got.status) ? new Response(countedBody(got.body, (bytes) => meter({ egressBytes: bytes })), got) : got;
      const location = res.headers.get("location");
      if (res.status < 300 || res.status > 399 || res.status === 304 || !location) return res;
      if (request.redirect === "error") throw new TypeError("fetch failed: redirect mode is \"error\"");
      if (!follow) return res;
      if (hop >= MAX_REDIRECTS) return deny(url, "too many redirects");
      const next = new URL(location, url);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = method === "HEAD" ? "HEAD" : "GET";
        body = null;
        headers.delete("content-type");
        headers.delete("content-length");
      } else if (body !== null) {
        // A 307 or 308 would resend a body that has already been sent: hand the redirect to the app.
        return res;
      }
      if (next.origin !== url.origin) headers.delete("authorization");
      await res.body?.cancel();
      url = next;
    }
  }
}

/** Platform events into app workers; infra's schedulers call it through ctx.exports. */
export class EventsEntrypoint extends WorkerEntrypoint<PlatformEnv> implements Events {
  async deliver(tenantId: string, appId: string, event: PlatformEvent): Promise<PlatformEventOutcome> {
    try {
      const m = compose(this.env, this.ctx);
      // A deleted tenant's apps get no events.
      if (!(await m.auth.hasTenant(tenantId))) return { status: 0, error: "no such tenant" };
      const app = await m.control.active(tenantId, appId);
      if (!app) return { status: 0, error: "the app has no active deployment", code: "E_NO_DEPLOYMENT" };
      const principal = m.auth.appPrincipal(tenantId, appId, crypto.randomUUID());
      const started = Date.now();
      const entry: Extract<NewLogEntry, { type: "event" }> = { type: "event", occurredAt: started, requestId: principal.requestId, deployment: app.deployment.id, event: event.type, status: 0, wallMs: 0 };
      let res: Response;
      try {
        res = await m.runtime.deliver(app, event, principal);
        entry.status = res.status;
      } catch (e) {
        entry.error = e instanceof Error ? e.message : String(e);
        throw e;
      } finally {
        entry.wallMs = Date.now() - started;
        m.observe.record(this.ctx, tenantId, appId, [entry]);
      }
      const outcome: PlatformEventOutcome = { status: res.status };
      if (event.type === "queue") {
        const text = await res.text();
        try {
          if (text) outcome.result = JSON.parse(text) as QueueEventResult;
        } catch {
          // Not JSON: the status alone decides.
        }
      } else if (!res.ok) {
        const text = await res.text();
        try {
          const error = (JSON.parse(text) as { error?: { message?: unknown; detail?: { cause?: unknown } } }).error;
          const cause = error?.detail?.cause;
          if (typeof error?.message === "string") outcome.error = error.message + (typeof cause === "string" ? ": " + cause : "");
        } catch {
          // Not an error body: the status alone tells.
        }
      } else await res.body?.cancel();
      return outcome;
    } catch (e) {
      return { status: 0, error: e instanceof Error ? e.message : String(e), ...(e instanceof RootstockError ? { code: e.code } : {}) };
    }
  }
}
