/*
 * The gateway: the platform's only HTTP entry.
 *
 *   /.well-known/jwks.json, /v1/...      auth first, then the admin API of control and infra
 *   /<tenant>/<appId>/<path>             an app: authenticate, rate limit, forward to its worker
 *   <key>.<domain>/<path>                the same app on its own origin, when ROOTSTOCK_APP_ORIGIN is set
 *                                        (origins.ts): nothing else is served on such a host
 *
 * Rate limits (ratelimit.ts): per address for failed authentications, per tenant for the admin API
 * and token exchange, per caller and per app for apps.
 *
 * CORS: app paths on the gateway's origin are open to every origin without credentials (they take a
 * Bearer token, never a cookie): preflights are answered here, before anything else, and every answer
 * carries Access-Control-Allow-Origin: *. The admin and operator API (/v1) send no CORS headers. On an
 * app's own origin the app decides: its preflights reach it, as anonymous.
 *
 * Every response carries Rootstock-Request-Id; every error is a RootstockError body.
 */
import {
  REQUEST_ID_HEADER,
  RESERVED_HEADER_PREFIX,
  RootstockError,
  TENANT_ID_PATTERN,
  isAppId,
  type Principal,
  type PrincipalKind,
} from "@graftweb/rootstock-protocol";
import { auditRequest, handleAudit } from "../audit.js";
import { compose } from "../compose.js";
import { limitBody, safeDecode } from "../http.js";
import { appRequestUrl, invokeCounted, SERVER_TIMING_HEADER } from "../runtime/index.js";
import { requestColo } from "../colo.js";
import type { PlatformEnv } from "../env.js";
import type { NewLogEntry, Observe } from "../observe/index.js";
import { clientAddress, countsAsFailure, createLimiter, type Limiter } from "../ratelimit.js";
import { appCookies, appForHost, appOriginResponse, onAppOrigins } from "./origins.js";

/** Methods a preflight allows on app paths. */
export const CORS_METHODS = "GET, HEAD, POST, PUT, PATCH, DELETE";
/** How long a browser may keep a preflight's answer, in seconds. */
export const CORS_MAX_AGE = 600;
/** A list of header names, as a preflight's Access-Control-Request-Headers carries it. */
const HEADER_LIST = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(\s*,\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+)*$/;

/** Largest request body the gateway forwards to an app. */
export const MAX_REQUEST_BYTES = 100 << 20;

/** What the gateway learned about a request to an app, for its log entry. */
interface Served {
  observe: Observe;
  tenantId: string;
  appId: string;
  deployment: string;
  /** The app's own path (after /<tenant>/<appId>), without the query. */
  path: string;
  principal?: PrincipalKind;
  code?: string;
}

export async function gatewayFetch(request: Request, env: PlatformEnv, ctx: ExecutionContext): Promise<Response> {
  const requestId = crypto.randomUUID();
  const started = Date.now();
  const served: { app?: Served } = {};
  const cors = corsApplies(env, request);
  if (cors && request.method === "OPTIONS" && request.headers.has("access-control-request-method")) return preflight(request, requestId);
  let response: Response;
  try {
    response = await route(request, env, ctx, requestId, served);
  } catch (e) {
    const error = toError(e);
    if (served.app) served.app.code = error.code;
    // The platform's own failure: the answer carries its cause, and so does the platform's log, for the operator.
    if (error.code === "E_INTERNAL") {
      const cause = error.detail?.cause ?? error.message;
      console.error(JSON.stringify({ rootstock: "error", requestId, method: request.method, path: new URL(request.url).pathname, code: error.code, cause }));
    }
    response = error.toResponse(requestId);
  }
  response = new Response(response.body, response);
  response.headers.set(REQUEST_ID_HEADER, requestId);
  if (cors) {
    // Whatever the app said: the gateway's origin is shared, and nothing on it uses credentials.
    response.headers.set("Access-Control-Allow-Origin", "*");
    response.headers.set("Access-Control-Expose-Headers", "*");
    response.headers.delete("Access-Control-Allow-Credentials");
    // Server-Timing is readable by any origin's front end too (PerformanceResourceTiming.serverTiming).
    response.headers.set("Timing-Allow-Origin", "*");
  }
  const app = served.app;
  if (app) {
    // The whole time at the gateway to the response's headers: authentication, limits, the app and its calls.
    // On Cloudflare, with the data center the gateway ran in: the app's binding calls start from there.
    const colo = requestColo(request);
    response.headers.append(SERVER_TIMING_HEADER, "rs-gateway;dur=" + (Date.now() - started) + (colo ? ';desc="' + colo + '"' : ""));
    const entry: NewLogEntry = { type: "request", occurredAt: started, requestId, deployment: app.deployment, method: request.method, path: app.path, status: response.status, wallMs: Date.now() - started };
    if (app.code) entry.code = app.code;
    if (app.principal) entry.principal = app.principal;
    app.observe.record(ctx, app.tenantId, app.appId, [entry]);
  }
  return response;
}

/** App paths on the gateway's origin: not the root, the admin API or the JWKS, nor any host under the app origins' domain. */
function corsApplies(env: PlatformEnv, request: Request): boolean {
  const url = new URL(request.url);
  if (url.pathname === "/" || url.pathname === "/.well-known/jwks.json" || url.pathname.startsWith("/v1/")) return false;
  try {
    return !onAppOrigins(env, url.host);
  } catch {
    return false; // an invalid ROOTSTOCK_APP_ORIGIN: route() reports it
  }
}

/**
 * The answer to a CORS preflight on an app path, without authentication, rate limits or a log entry:
 * a preflight carries no credentials, and the request it announces is checked like any other.
 */
function preflight(request: Request, requestId: string): Response {
  const headers = new Headers({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": CORS_METHODS,
    "Access-Control-Max-Age": String(CORS_MAX_AGE),
    Vary: "Access-Control-Request-Headers",
    [REQUEST_ID_HEADER]: requestId,
  });
  // "*" does not cover Authorization: name the headers the request asks for.
  const asked = request.headers.get("access-control-request-headers")?.trim();
  if (asked && HEADER_LIST.test(asked)) headers.set("Access-Control-Allow-Headers", asked);
  return new Response(null, { status: 204, headers });
}

function toError(e: unknown): RootstockError {
  if (e instanceof RootstockError) return e;
  return new RootstockError("E_INTERNAL", "internal error", { cause: e instanceof Error ? e.message : String(e) });
}

/** /v1 paths that are not the admin API: token exchange and the operator API. */
const NOT_ADMIN = /^\/v1\/(token|tenants(\/.*)?|catalog(\/.*)?)$/;

async function route(request: Request, env: PlatformEnv, ctx: ExecutionContext, requestId: string, served: { app?: Served }): Promise<Response> {
  const limiter = createLimiter(env);
  const address = clientAddress(request, env);
  // An address that keeps failing to authenticate is refused before any signature is checked.
  limiter.checkFailures(address);
  try {
    const res = await dispatch(request, env, ctx, requestId, served, limiter, address);
    if (res.platform && res.response.status === 401 && request.headers.has("authorization")) limiter.failed(address);
    return res.response;
  } catch (e) {
    if (e instanceof RootstockError && countsAsFailure(request, e)) limiter.failed(address);
    throw e;
  }
}

async function dispatch(
  request: Request,
  env: PlatformEnv,
  ctx: ExecutionContext,
  requestId: string,
  served: { app?: Served },
  limiter: Limiter,
  address: string | undefined,
): Promise<{ response: Response; platform: boolean }> {
  const url = new URL(request.url);
  const m = compose(env, ctx);
  const platform = (response: Response) => ({ response, platform: true });

  // An app's own origin: every path is the app's.
  const own = await appForHost(env, url.host, { tenantIds: () => m.auth.tenantIds(), appIds: (tenantId) => m.control.appIds(tenantId) });
  if (own) return serveApp(request, url, ctx, m, requestId, served, limiter, address, { ...own, path: url.pathname, origin: true });

  if (url.pathname === "/.well-known/jwks.json" || url.pathname.startsWith("/v1/")) {
    if (url.pathname.startsWith("/v1/") && !NOT_ADMIN.test(url.pathname)) {
      // auth.admin verifies a request once; the handlers below get the same answer.
      const { tenantId } = await m.auth.admin(request);
      await limiter.admin(tenantId);
      // An admin request may create the tenant's first objects (an app's state, its database): they go where the tenant's location says.
      await m.control.knowLocation(tenantId);
    }
    const own = await m.auth.handle(request, url);
    if (own) {
      await auditRequest(env, request, url, own, requestId, () => m.auth.admin(request));
      return platform(own);
    }
    if (url.pathname.startsWith("/v1/tenants/") || url.pathname.startsWith("/v1/catalog/")) {
      m.auth.operator(request);
      const res = await m.control.handleOperator(request, url);
      if (!res) throw new RootstockError("E_NOT_FOUND", "no such operator endpoint: " + request.method + " " + url.pathname);
      await auditRequest(env, request, url, res, requestId, () => m.auth.admin(request));
      return platform(res);
    }
    const identity = await m.auth.admin(request);
    const { tenantId } = identity;
    const res = (await m.control.handle(request, url, tenantId)) ?? (await m.infra.handle(request, url, tenantId)) ?? (await m.observe.handle(request, url, tenantId)) ?? (await handleAudit(env, request, url, tenantId));
    if (res) {
      await auditRequest(env, request, url, res, requestId, async () => identity);
      return platform(res);
    }
    throw new RootstockError("E_NOT_FOUND", "no such admin endpoint: " + request.method + " " + url.pathname);
  }
  if (url.pathname === "/") return platform(Response.json({ rootstock: 1 }));

  const parts = /^\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!parts) throw new RootstockError("E_NOT_FOUND", "gateway paths are /<tenant>/<appId>/<path>");
  const tenantId = parts[1]!;
  const appId = safeDecode(parts[2]!);
  const path = parts[3] ?? "/";
  if (!TENANT_ID_PATTERN.test(tenantId) || appId === undefined || !isAppId(appId)) throw new RootstockError("E_NOT_FOUND", "no such tenant or app");
  return serveApp(request, url, ctx, m, requestId, served, limiter, address, { tenantId, appId, path, origin: false });
}

/** A request to an app, on the gateway's origin (/<tenant>/<appId>/<path>) or on the app's own. */
async function serveApp(
  request: Request,
  url: URL,
  ctx: ExecutionContext,
  m: ReturnType<typeof compose>,
  requestId: string,
  served: { app?: Served },
  limiter: Limiter,
  address: string | undefined,
  to: { tenantId: string; appId: string; path: string; origin: boolean },
): Promise<{ response: Response; platform: boolean }> {
  const { tenantId, appId, path } = to;
  // The URL the app sees; refuses event paths, and "//host/…" cannot change its host.
  const target = appRequestUrl(url.origin, path, url.search);
  if (Number(request.headers.get("content-length") ?? "0") > MAX_REQUEST_BYTES) throw new RootstockError("E_PAYLOAD_TOO_LARGE", "the request body is over " + MAX_REQUEST_BYTES + " bytes");

  const app = await m.control.active(tenantId, appId, { split: true });
  if (!app) {
    if (!(await m.control.exists(tenantId, appId))) throw new RootstockError("E_NOT_FOUND", "no such tenant or app");
    throw new RootstockError("E_NO_DEPLOYMENT", "the app has no active deployment", { appId });
  }
  const log: Served = { observe: m.observe, tenantId, appId, deployment: app.deployment.id, path };
  served.app = log;

  // Inbound platform headers never count; auth sees the gateway's request id.
  const inbound = new Headers();
  for (const [name, value] of request.headers) if (!name.toLowerCase().startsWith(RESERVED_HEADER_PREFIX)) inbound.append(name, value);
  inbound.set(REQUEST_ID_HEADER, requestId);
  // On its own origin a CORS preflight is the app's to answer. It carries no credentials, so the app gets it as anonymous.
  const preflight = to.origin && request.method === "OPTIONS" && request.headers.has("access-control-request-method") && !request.headers.has("authorization");
  const principal: Principal = preflight
    ? { tenantId, kind: "anonymous", scopes: [], requestId }
    : await m.auth.authenticate(new Request(request.url, { method: request.method, headers: inbound }), { tenantId, appId, path }, app.manifest);
  log.principal = principal.kind;
  await limiter.app(tenantId, appId, principal, address, app.rateLimits);

  // The app sees its own path, without credentials or platform headers; on its own origin, its __Host- cookies.
  const headers = new Headers(inbound);
  headers.delete("authorization");
  headers.delete("cookie");
  headers.delete(REQUEST_ID_HEADER);
  const cookies = to.origin ? appCookies(request.headers.get("cookie")) : undefined;
  if (cookies) headers.set("cookie", cookies);
  const forwarded = new Request(target, {
    method: request.method,
    headers,
    body: request.body && limitBody(request.body, MAX_REQUEST_BYTES),
    redirect: "manual",
  });
  const res = await invokeCounted(ctx, m.control, tenantId, app, () => m.runtime.invoke(app, forwarded, { ...principal, tenantId, requestId }, undefined, true));
  return { response: to.origin ? appOriginResponse(res) : appResponse(res), platform: false };
}

/**
 * On the gateway's origin apps share one origin, so nothing an app returns may act on it: no cookies
 * (they would reach every app), no sniffing, and any document it serves runs sandboxed in an
 * opaque origin. An app's own Content-Security-Policy only adds restrictions to this one.
 */
export function appResponse(res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.delete("set-cookie");
  out.headers.set("X-Content-Type-Options", "nosniff");
  out.headers.append("Content-Security-Policy", "sandbox");
  return out;
}
