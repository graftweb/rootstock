/*
 * The main module the runtime adds to every app worker. It imports the app's entry module and
 * exports the entrypoint the gateway calls: handle(request, rs), where rs is a platform stub whose
 * props fix this request's principal. The wrapper builds env.RS from it, wraps infra's binding
 * stubs into the protocol's interfaces (wrapEnv) and puts the principal on ctx. Platform events
 * arrive by a separate method, event(type, body, principal, rs), which only the platform calls:
 * no request, whatever its path, can reach scheduled() or queue().
 */
import { EVENTS_PATH, PRINCIPAL_HEADER, REQUEST_ID_HEADER } from "@graftweb/rootstock-protocol";

/** Module name of the wrapper in the loaded worker. */
export const WRAPPER_MODULE = "__rootstock/main.js";
/** Module name of infra's binding shim (export function wrapEnv(env)). */
export const SHIM_MODULE = "__rootstock/bindings.js";
/** The entrypoint the wrapper exports. */
export const WRAPPER_ENTRYPOINT = "RootstockEntry";
/** The env key with what env.RS needs synchronously: tenantId, appId, deployment. */
export const META_KEY = "__rootstock_meta";
/** Messages of the platform's own limit errors (subrequests, CPU, memory), on workerd and Cloudflare. */
export const LIMIT_ERROR = /too many subrequests|exceeded (?:its )?cpu|cpu time limit|memory limit|exceeded memory|concurrency limit exceeded/i;

/** A shim for when infra provides none: env as it is. */
export const IDENTITY_SHIM = "export function wrapEnv(env) { return env; }\n";

/** A module specifier from the wrapper (in __rootstock/) to a package path. */
function specifier(path: string): string {
  return "../" + path.split("/").map(encodeURIComponent).join("/");
}

export function wrapperSource(mainModule: string): string {
  return `import { WorkerEntrypoint } from "cloudflare:workers";
import * as appModule from ${JSON.stringify(specifier(mainModule))};
import { wrapEnv } from "./bindings.js";

const app = appModule.default ?? {};
const EVENTS = ${JSON.stringify(EVENTS_PATH)};
const PRINCIPAL = ${JSON.stringify(PRINCIPAL_HEADER)};
const REQUEST_ID = ${JSON.stringify(REQUEST_ID_HEADER)};
const META = ${JSON.stringify(META_KEY)};
const BASE = "http://rootstock.invalid";
const LIMIT = ${LIMIT_ERROR.toString()};

let baseEnv;
let resources;
function envFor(raw, rs) {
  if (!baseEnv) {
    const copy = { ...raw };
    delete copy[META];
    const wrapped = wrapEnv(copy);
    resources = wrapped.__rootstock_resources ?? raw.__rootstock_resources ?? {};
    // The platform's own keys are not the app's business.
    baseEnv = Object.fromEntries(Object.entries(wrapped).filter(([key]) => !key.startsWith("__rootstock_")));
  }
  return { ...baseEnv, RS: platform(rs, raw[META] ?? {}, resources) };
}

function toRequest(input, init) {
  if (input instanceof Request) return init ? new Request(input, init) : input;
  return new Request(new URL(String(input), BASE), init);
}

function platform(rs, meta, resources) {
  const fetcher = (call) => ({ fetch: (input, init) => call(toRequest(input, init)) });
  const scope = (userId) => ({
    app: (appId, options) => fetcher((request) => rs.appFetch(String(appId), request, { as: options?.as, userId })),
    host: (options) => fetcher((request) => rs.hostFetch(request, { as: options?.as, userId })),
  });
  return Object.freeze({
    tenantId: meta.tenantId,
    appId: meta.appId,
    deployment: Object.freeze({ ...meta.deployment }),
    resources,
    ...scope(undefined),
    asUser: (userId) => Object.freeze(scope(String(userId))),
  });
}

function principalHeader(principal) {
  const bytes = new TextEncoder().encode(JSON.stringify(principal));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function readPrincipal(request) {
  const value = request.headers.get(PRINCIPAL);
  if (!value) return undefined;
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
}

function errorResponse(code, status, message, requestId, detail) {
  return Response.json({ error: { code, message, detail, requestId } }, { status });
}

function failure(e, requestId) {
  if (e && typeof e.toResponse === "function") return e.toResponse(requestId);
  const message = e instanceof Error ? e.message : String(e);
  if (LIMIT.test(message)) return errorResponse("E_LIMIT_EXCEEDED", 503, "the app's worker exceeded a platform limit", requestId, { cause: message });
  return errorResponse("E_INTERNAL", 500, "the app's worker threw an exception", requestId, { cause: message });
}

function context(ctx, principal) {
  return {
    waitUntil: (promise) => ctx.waitUntil(promise),
    passThroughOnException() {},
    props: undefined,
    principal,
  };
}

async function queueBatch(handler, event, env, ctx) {
  const state = new Map();
  let batch;
  const messages = event.messages.map((m) => ({
    id: m.id,
    body: m.body,
    attempts: m.attempts,
    timestamp: m.timestamp,
    ack() { state.set(m.id, { ack: true }); },
    retry(options) { state.set(m.id, { delaySeconds: options?.delaySeconds }); },
  }));
  const queueBatchObject = {
    queue: event.queue,
    messages,
    ackAll() { batch = { ack: true }; },
    retryAll(options) { batch = { delaySeconds: options?.delaySeconds }; },
  };
  let threw;
  try {
    await handler(queueBatchObject, env, ctx);
  } catch (e) {
    threw = e;
  }
  const ack = [];
  const retry = [];
  for (const m of event.messages) {
    const s = state.get(m.id) ?? batch ?? (threw ? {} : { ack: true });
    if (s.ack) ack.push(m.id);
    else retry.push(s.delaySeconds === undefined ? { id: m.id } : { id: m.id, delaySeconds: s.delaySeconds });
  }
  return Response.json(threw ? { ack, error: String(threw?.message ?? threw) } : { ack, retry }, { status: threw ? 500 : 200 });
}

export class ${WRAPPER_ENTRYPOINT} extends WorkerEntrypoint {
  // An HTTP request (gateway or another app). Event paths are never served here.
  async handle(request, rs) {
    const requestId = request.headers.get(REQUEST_ID) ?? undefined;
    let principal;
    try {
      principal = readPrincipal(request);
    } catch {
      return errorResponse("E_INTERNAL", 500, "malformed principal header", requestId);
    }
    if (new URL(request.url).pathname.startsWith(EVENTS)) return errorResponse("E_NOT_FOUND", 404, "platform event paths are not reachable by requests", requestId);
    const env = envFor(this.env, rs);
    const ctx = context(this.ctx, principal);
    try {
      if (typeof app.fetch !== "function") return errorResponse("E_NOT_FOUND", 404, "the app's worker has no fetch handler", requestId);
      return await app.fetch(request, env, ctx);
    } catch (e) {
      return failure(e, requestId);
    }
  }

  // A platform event, only from the platform's events entrypoint: to scheduled() or queue(), or
  // as POST ${EVENTS_PATH}<type> to fetch() when the app has no such handler.
  async event(type, body, principal, rs) {
    const requestId = principal?.requestId;
    const env = envFor(this.env, rs);
    const ctx = context(this.ctx, principal);
    try {
      if (type === "scheduled" && typeof app.scheduled === "function") {
        await app.scheduled(body, env, ctx);
        return new Response(null, { status: 204 });
      }
      if (type === "queue" && typeof app.queue === "function") return await queueBatch(app.queue.bind(app), body, env, ctx);
      if (typeof app.fetch !== "function") return errorResponse("E_NOT_FOUND", 404, "the app's worker handles no " + type + " events", requestId);
      const request = new Request(BASE + EVENTS + type, { method: "POST", headers: { "content-type": "application/json", [PRINCIPAL]: principalHeader(principal), [REQUEST_ID]: requestId ?? "" }, body: JSON.stringify(body) });
      return await app.fetch(request, env, ctx);
    } catch (e) {
      return failure(e, requestId);
    }
  }
}

export default {
  fetch() {
    return new Response("not reachable directly", { status: 404 });
  },
};
`;
}
