/*
 * The gateway: the platform's only HTTP entry.
 *
 *   /.well-known/jwks.json, /v1/...      auth first, then the admin API of control and infra
 *   /<tenant>/<appId>/<path>             an app: authenticate, rate limit, forward to its worker
 *
 * Every response carries Rootstock-Request-Id; every error is a RootstockError body.
 */
import {
  REQUEST_ID_HEADER,
  RESERVED_HEADER_PREFIX,
  RootstockError,
  TENANT_ID_PATTERN,
  isAppId,
} from "@graftweb/rootstock-protocol";
import { compose } from "../compose.js";
import { limitBody, safeDecode } from "../http.js";
import { appRequestUrl } from "../runtime/index.js";
import type { PlatformEnv } from "../env.js";
import { ANONYMOUS_RATE, APP_RATE, take } from "./ratelimit.js";

/** Largest request body the gateway forwards to an app. */
export const MAX_REQUEST_BYTES = 100 << 20;

export async function gatewayFetch(request: Request, env: PlatformEnv, ctx: ExecutionContext): Promise<Response> {
  const requestId = crypto.randomUUID();
  let response: Response;
  try {
    response = await route(request, env, ctx, requestId);
  } catch (e) {
    response = toError(e).toResponse(requestId);
  }
  response = new Response(response.body, response);
  response.headers.set(REQUEST_ID_HEADER, requestId);
  return response;
}

function toError(e: unknown): RootstockError {
  if (e instanceof RootstockError) return e;
  return new RootstockError("E_INTERNAL", "internal error", { cause: e instanceof Error ? e.message : String(e) });
}

async function route(request: Request, env: PlatformEnv, ctx: ExecutionContext, requestId: string): Promise<Response> {
  const url = new URL(request.url);
  const m = compose(env, ctx);

  if (url.pathname === "/.well-known/jwks.json" || url.pathname.startsWith("/v1/")) {
    const own = await m.auth.handle(request, url);
    if (own) return own;
    const { tenantId } = await m.auth.admin(request);
    const res = (await m.control.handle(request, url, tenantId)) ?? (await m.infra.handle(request, url, tenantId));
    if (res) return res;
    throw new RootstockError("E_NOT_FOUND", "no such admin endpoint: " + request.method + " " + url.pathname);
  }
  if (url.pathname === "/") return Response.json({ rootstock: 1 });

  const parts = /^\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!parts) throw new RootstockError("E_NOT_FOUND", "gateway paths are /<tenant>/<appId>/<path>");
  const tenantId = parts[1]!;
  const appId = safeDecode(parts[2]!);
  const path = parts[3] ?? "/";
  if (!TENANT_ID_PATTERN.test(tenantId) || appId === undefined || !isAppId(appId)) throw new RootstockError("E_NOT_FOUND", "no such tenant or app");
  // The URL the app sees; refuses event paths, and "//host/…" cannot change its host.
  const target = appRequestUrl(url.origin, path, url.search);
  if (Number(request.headers.get("content-length") ?? "0") > MAX_REQUEST_BYTES) throw new RootstockError("E_PAYLOAD_TOO_LARGE", "the request body is over " + MAX_REQUEST_BYTES + " bytes");

  const app = await m.control.active(tenantId, appId);
  if (!app) {
    if (!(await m.control.exists(tenantId, appId))) throw new RootstockError("E_NOT_FOUND", "no such tenant or app");
    throw new RootstockError("E_NO_DEPLOYMENT", "the app has no active deployment", { appId });
  }

  // Inbound platform headers never count; auth sees the gateway's request id.
  const inbound = new Headers();
  for (const [name, value] of request.headers) if (!name.toLowerCase().startsWith(RESERVED_HEADER_PREFIX)) inbound.append(name, value);
  inbound.set(REQUEST_ID_HEADER, requestId);
  const principal = await m.auth.authenticate(new Request(request.url, { method: request.method, headers: inbound }), { tenantId, appId, path }, app.manifest);
  const limited = take(tenantId + "/" + appId + (principal.kind === "anonymous" ? "/anonymous" : ""), principal.kind === "anonymous" ? ANONYMOUS_RATE : APP_RATE);
  if (limited) {
    const res = new RootstockError("E_RATE_LIMITED", "too many requests for this app").toResponse(requestId);
    res.headers.set("Retry-After", String(limited));
    return res;
  }

  // The app sees its own path on the gateway's origin, without credentials or platform headers.
  const headers = new Headers(inbound);
  headers.delete("authorization");
  headers.delete("cookie");
  headers.delete(REQUEST_ID_HEADER);
  const forwarded = new Request(target, {
    method: request.method,
    headers,
    body: request.body && limitBody(request.body, MAX_REQUEST_BYTES),
    redirect: "manual",
  });
  const res = await m.runtime.invoke(app, forwarded, { ...principal, tenantId, requestId });
  return appResponse(res);
}

/**
 * Apps share the gateway's origin, so nothing an app returns may act on that origin: no cookies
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
