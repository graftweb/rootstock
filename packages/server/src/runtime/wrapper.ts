/*
 * The main module the runtime adds to every app worker. It imports the app's entry module and
 * exports the entrypoint the gateway calls: handle(request, rs), where rs is a platform stub whose
 * props fix this request's principal. The wrapper builds env.RS from it, wraps infra's binding
 * stubs into the protocol's interfaces (wrapEnv) and puts the principal on ctx. Platform events
 * arrive by a separate method, event(type, body, principal, rs), which only the platform calls:
 * no request, whatever its path, can reach scheduled(), queue() or health().
 *
 * The wrapper also takes over console: what the worker logs (and the exceptions it throws) is
 * collected, secret values masked, and sent to the app's log with rs.log() before the response
 * returns. A line is tagged with its request when only one request is in flight in the isolate.
 * Lines logged after the response (a streaming body, waitUntil) go with the next request.
 *
 * The wrapper also counts each invocation's subrequests (binding calls, env.RS calls and global
 * fetch()) against the manifest's limits.subrequests and throws "Too many subrequests" past it, as
 * Cloudflare's Worker Loader does: workerd enforces no subrequest limit, so without this count the
 * limit would hold on one platform only. The count follows the invocation with AsyncLocalStorage
 * (the nodejs_als compatibility flag); work outside any invocation (module scope) is not counted.
 */
import { EVENTS_PATH, PRINCIPAL_HEADER, REQUEST_ID_HEADER } from "@graftweb/rootstock-protocol";
import { MAX_CONSOLE_BATCH, MAX_MESSAGE } from "../observe/entries.js";

/** Module name of the wrapper in the loaded worker. */
export const WRAPPER_MODULE = "__rootstock/main.js";
/** Module name of infra's binding shim (export function wrapEnv(env)). */
export const SHIM_MODULE = "__rootstock/bindings.js";
/** The entrypoint the wrapper exports. */
export const WRAPPER_ENTRYPOINT = "RootstockEntry";
/** The env key with what env.RS needs synchronously: tenantId, appId, deployment. */
export const META_KEY = "__rootstock_meta";
/** Compatibility flag every app worker gets: AsyncLocalStorage, for the subrequest count. */
export const WRAPPER_COMPAT_FLAG = "nodejs_als";
/** Messages of the platform's own limit errors (subrequests, CPU, memory), on workerd and Cloudflare. */
export const LIMIT_ERROR = /too many subrequests|exceeded (?:its )?cpu|cpu time limit|memory limit|exceeded memory|concurrency limit exceeded/i;

/** Response header by which the wrapper tells the runtime that the app's code hit a platform limit (it never leaves the runtime). */
export const LIMIT_HEADER = "Rootstock-Limit-Exceeded";

/** A shim for when infra provides none: env as it is. */
export const IDENTITY_SHIM = "export function wrapEnv(env) { return env; }\n";

/** A module specifier from the wrapper (in __rootstock/) to a package path. */
function specifier(path: string): string {
  return "../" + path.split("/").map(encodeURIComponent).join("/");
}

export function wrapperSource(mainModule: string): string {
  return `import { WorkerEntrypoint } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import * as appModule from ${JSON.stringify(specifier(mainModule))};
import { wrapEnv } from "./bindings.js";

const app = appModule.default ?? {};
const EVENTS = ${JSON.stringify(EVENTS_PATH)};
const PRINCIPAL = ${JSON.stringify(PRINCIPAL_HEADER)};
const REQUEST_ID = ${JSON.stringify(REQUEST_ID_HEADER)};
const META = ${JSON.stringify(META_KEY)};
const BASE = "http://rootstock.invalid";
const LIMIT = ${LIMIT_ERROR.toString()};
const LIMIT_HEADER = ${JSON.stringify(LIMIT_HEADER)};
const MAX_LOGS = ${MAX_CONSOLE_BATCH - 1};
const MAX_MESSAGE = ${MAX_MESSAGE};

// console: collected for the app's log, sent by flushLogs().
let logs = [];
let dropped = 0;
let masks = [];
const inflight = new Set();
function show(value) {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack || String(value);
  try {
    const s = JSON.stringify(value);
    return s === undefined ? String(value) : s;
  } catch {
    return String(value);
  }
}
function mask(text) {
  for (const m of masks) text = text.split(m).join("***");
  return text;
}
function capture(type, level, args) {
  if (logs.length >= MAX_LOGS) {
    dropped++;
    return;
  }
  let message = args.map(show).join(" ");
  if (message.length > MAX_MESSAGE) message = message.slice(0, MAX_MESSAGE);
  const entry = { type, level, message: mask(message), at: Date.now() };
  if (inflight.size === 1) entry.requestId = inflight.values().next().value;
  logs.push(entry);
}
for (const level of ["debug", "info", "log", "warn", "error"]) console[level] = (...args) => capture("console", level, args);
console.trace = (...args) => capture("console", "debug", args);
async function flushLogs(rs) {
  if (!logs.length && !dropped) return;
  const batch = logs;
  if (dropped) batch.push({ type: "console", level: "warn", message: dropped + " more log lines were dropped", at: Date.now() });
  logs = [];
  dropped = 0;
  try {
    await rs.log(batch);
  } catch {
    // The log is best effort; the response is what matters.
  }
}

// Subrequests of the current invocation: { n, limit }.
const invocation = new AsyncLocalStorage();
function count() {
  const c = invocation.getStore();
  if (c && ++c.n > c.limit) throw new Error("Too many subrequests: this invocation made more than " + c.limit + " (limits.subrequests)");
}
function counted(raw) {
  return new Proxy(raw, {
    get(target, key) {
      const value = target[key];
      if (typeof key !== "string" || key === "then" || typeof value !== "function") return value;
      // An RPC stub's members are stubs too: call them as methods, never through .apply.
      return (...args) => {
        count();
        return target[key](...args);
      };
    },
  });
}
const platformFetch = globalThis.fetch;
globalThis.fetch = function fetch(input, init) {
  count();
  return platformFetch(input, init);
};
function track(raw, fn) {
  const limit = raw[META]?.subrequests;
  return typeof limit === "number" ? invocation.run({ n: 0, limit }, fn) : fn();
}

let baseEnv;
let resources;
function envFor(raw, rs) {
  if (!baseEnv) {
    const copy = { ...raw };
    delete copy[META];
    for (const name of Object.keys(raw.__rootstock_bindings ?? {})) if (copy[name]) copy[name] = counted(copy[name]);
    const wrapped = wrapEnv(copy);
    resources = wrapped.__rootstock_resources ?? raw.__rootstock_resources ?? {};
    // Short values would mask ordinary words.
    masks = (raw[META]?.secrets ?? []).map((name) => raw[name]).filter((v) => typeof v === "string" && v.length >= 6);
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
  const fetcher = (call) => ({
    fetch: (input, init) => {
      count();
      return call(toRequest(input, init));
    },
  });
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
  if (LIMIT.test(message)) {
    const res = errorResponse("E_LIMIT_EXCEEDED", 503, "the app's worker exceeded a platform limit", requestId, { cause: message });
    res.headers.set(LIMIT_HEADER, message.slice(0, 200).replace(/[^\x20-\x7e]/g, "?"));
    return res;
  }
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
    capture("exception", "error", [e]);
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
    if (requestId) inflight.add(requestId);
    let response;
    try {
      if (typeof app.fetch !== "function") response = errorResponse("E_NOT_FOUND", 404, "the app's worker has no fetch handler", requestId);
      else response = await track(this.env, () => app.fetch(request, env, ctx));
    } catch (e) {
      capture("exception", "error", [e]);
      response = failure(e, requestId);
    }
    await flushLogs(rs);
    if (requestId) inflight.delete(requestId);
    return response;
  }

  // A platform event, only from the platform (its events entrypoint, or control's smoke check):
  // to scheduled(), queue() or health(), or
  // as POST ${EVENTS_PATH}<type> to fetch() when the app has no such handler.
  async event(type, body, principal, rs) {
    const requestId = principal?.requestId;
    const env = envFor(this.env, rs);
    const ctx = context(this.ctx, principal);
    if (requestId) inflight.add(requestId);
    try {
      return await track(this.env, () => dispatch(type, body, principal, env, ctx));
    } catch (e) {
      capture("exception", "error", [e]);
      return failure(e, requestId);
    } finally {
      await flushLogs(rs);
      if (requestId) inflight.delete(requestId);
    }
  }
}

async function dispatch(type, body, principal, env, ctx) {
  const requestId = principal?.requestId;
  if (type === "scheduled" && typeof app.scheduled === "function") {
    await app.scheduled(body, env, ctx);
    return new Response(null, { status: 204 });
  }
  if (type === "queue" && typeof app.queue === "function") return await queueBatch(app.queue.bind(app), body, env, ctx);
  if (type === "health" && typeof app.health === "function") {
    const result = await app.health(body, env, ctx);
    return result instanceof Response ? result : new Response(null, { status: 204 });
  }
  // Only a handler the app exports can confirm a purge: a catch-all fetch() would answer 2xx without deleting anything.
  if (type === "purge-user") {
    if (typeof app.purgeUser !== "function") return errorResponse("E_NOT_FOUND", 404, "the app's worker has no purgeUser handler", requestId);
    await app.purgeUser(body, env, ctx);
    return new Response(null, { status: 204 });
  }
  if (typeof app.fetch !== "function") return errorResponse("E_NOT_FOUND", 404, "the app's worker handles no " + type + " events", requestId);
  const request = new Request(BASE + EVENTS + type, { method: "POST", headers: { "content-type": "application/json", [PRINCIPAL]: principalHeader(principal), [REQUEST_ID]: requestId ?? "" }, body: JSON.stringify(body) });
  return await app.fetch(request, env, ctx);
}

export default {
  fetch() {
    return new Response("not reachable directly", { status: 404 });
  },
};
`;
}
