/*
 * A small router for app workers: method and path patterns, path parameters, and the scopes or
 * signed-in user a route needs. A RootstockError a handler throws becomes its JSON error response
 * (in defineWorker, or in router.fetch on its own).
 */
import { REQUEST_ID_HEADER, RootstockError } from "@graftweb/rootstock-protocol";
import { requireScope, requireUser, type WorkerContext, type WorkerEnv } from "./index.js";

/** The context of a routed request: the worker's ctx and the route's path parameters. */
export interface RouteContext extends WorkerContext {
  /** Path parameters by name (":id"), decoded; "*" holds the rest of the path for a trailing "*". */
  readonly params: Record<string, string>;
}

export type RouteHandler<Env> = (request: Request, env: WorkerEnv<Env>, ctx: RouteContext) => Response | Promise<Response>;

export interface RouteOptions {
  /** Scopes the caller needs, all of them (E_FORBIDDEN otherwise). */
  scope?: string | string[];
  /** Whether the call needs a signed-in user (E_UNAUTHENTICATED otherwise). */
  user?: boolean;
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
/** Adds a route for one method: router.get(pattern, handler), or with options (or one scope) before the handler. */
export type AddRoute<Env> = {
  (pattern: string, handler: RouteHandler<Env>): Router<Env>;
  /** A string is the one scope the route needs. */
  (pattern: string, options: RouteOptions | string, handler: RouteHandler<Env>): Router<Env>;
};

export interface Router<Env> {
  get: AddRoute<Env>;
  post: AddRoute<Env>;
  put: AddRoute<Env>;
  patch: AddRoute<Env>;
  delete: AddRoute<Env>;
  /** Route the request: 404 E_NOT_FOUND when no pattern matches, 405 with Allow when no route has the method. */
  fetch(request: Request, env: WorkerEnv<Env>, ctx: WorkerContext): Promise<Response>;
}

interface Route<Env> {
  method: Method;
  segments: string[];
  rest: boolean;
  options: RouteOptions;
  handler: RouteHandler<Env>;
}

function compile(pattern: string): { segments: string[]; rest: boolean } {
  if (!pattern.startsWith("/")) throw new TypeError("a route pattern starts with /: " + pattern);
  const segments = pattern.split("/").slice(1);
  const rest = segments[segments.length - 1] === "*";
  if (rest) segments.pop();
  if (segments.slice(0, -1).includes("") || segments.includes("*")) throw new TypeError('"*" may only end a route pattern, and segments are not empty: ' + pattern);
  return { segments, rest };
}

function match(route: { segments: string[]; rest: boolean }, parts: string[]): Record<string, string> | undefined {
  if (route.rest ? parts.length < route.segments.length : parts.length !== route.segments.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < route.segments.length; i++) {
    const s = route.segments[i]!;
    const p = parts[i]!;
    if (s.startsWith(":")) {
      if (p === "") return undefined;
      params[s.slice(1)] = p;
    } else if (s !== p) return undefined;
  }
  if (route.rest) params["*"] = parts.slice(route.segments.length).join("/");
  return params;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new RootstockError("E_REQUEST_INVALID", "the path has a malformed escape");
  }
}

/** `router<Env>().get("/notes/:id", "notes.read", (request, env, ctx) => …)`; use `fetch` as the worker's fetch handler. */
export function router<Env = Record<string, unknown>>(): Router<Env> {
  const routes: Route<Env>[] = [];
  const add =
    (method: Method): AddRoute<Env> =>
    (pattern: string, a: RouteOptions | string | RouteHandler<Env>, b?: RouteHandler<Env>) => {
      const handler = typeof a === "function" ? a : b;
      if (!handler) throw new TypeError("a route needs a handler: " + method + " " + pattern);
      const options = typeof a === "function" ? {} : typeof a === "string" ? { scope: a } : a;
      routes.push({ method, ...compile(pattern), options, handler });
      return self;
    };
  const self: Router<Env> = {
    get: add("GET"),
    post: add("POST"),
    put: add("PUT"),
    patch: add("PATCH"),
    delete: add("DELETE"),
    async fetch(request, env, ctx) {
      try {
        const parts = new URL(request.url).pathname.split("/").slice(1);
        const method = request.method === "HEAD" ? "GET" : request.method;
        const allowed = new Set<string>();
        for (const route of routes) {
          const raw = match(route, parts);
          if (!raw) continue;
          if (route.method !== method) {
            allowed.add(route.method);
            continue;
          }
          const params: Record<string, string> = {};
          for (const [k, v] of Object.entries(raw)) params[k] = decode(v);
          if (route.options.user) requireUser(ctx);
          const scopes = route.options.scope === undefined ? [] : Array.isArray(route.options.scope) ? route.options.scope : [route.options.scope];
          if (scopes.length) requireScope(ctx, ...scopes);
          return await route.handler(request, env, { principal: ctx.principal, waitUntil: (p) => ctx.waitUntil(p), params });
        }
        if (allowed.size) {
          if (allowed.has("GET")) allowed.add("HEAD");
          const allow = [...allowed].sort().join(", ");
          const body = { error: { code: "E_NOT_FOUND", message: request.method + " is not allowed here; " + allow + " is", detail: { allow: [...allowed].sort() } } };
          return Response.json(body, { status: 405, headers: { allow } });
        }
        throw new RootstockError("E_NOT_FOUND", "no route for " + request.method + " " + new URL(request.url).pathname);
      } catch (e) {
        if (e instanceof RootstockError) return e.toResponse(request.headers.get(REQUEST_ID_HEADER) ?? undefined);
        throw e;
      }
    },
  };
  return self;
}
