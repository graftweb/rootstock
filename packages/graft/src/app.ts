/*
 * The app side: backend(app).fetch calls the app's backend through the host (rootstock.fetch) and returns a
 * standard Response. The app never holds a credential and needs no connect-src for the gateway.
 */
import type { CallOptions } from "@graftweb/app";
import { FETCH_METHOD, TOKEN_METHOD, type DirectToken, type FetchRequest, type FetchResponse, type TokenRequest, type WireBody } from "./wire.js";

export * from "./wire.js";

/** What backend() needs of a GraftApp. */
export interface BackendApp {
  with(opts: CallOptions): { call(target: "host", method: string, ...args: unknown[]): Promise<unknown> };
}

export interface BackendOptions {
  /** Another app's backend. Default: this app's own. */
  target?: string;
  /** Time to wait for the response head, in ms. Default: Graft's call timeout. */
  timeoutMs?: number;
}

export interface Backend {
  /** fetch() against the backend: input is a path ("/orders?open=1") or a Request whose URL path is used. */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /** A token to call the gateway directly, when the host allows it (rootstock.token). */
  token(opts?: { scope?: string }): Promise<DirectToken>;
}

const NULL_BODY = new Set([101, 204, 205, 304]);

function pathOf(input: string | URL | Request): string {
  if (typeof input === "string") {
    if (!input.startsWith("/") || input.startsWith("//")) throw new TypeError("backend.fetch takes a path starting with \"/\", such as \"/orders\"");
    return input;
  }
  const u = input instanceof URL ? input : new URL(input.url);
  return u.pathname + u.search;
}

async function bodyOf(body: BodyInit | null | undefined, headers: Headers): Promise<WireBody | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body) || body instanceof Blob || body instanceof ReadableStream) return body as WireBody;
  // FormData, URLSearchParams: let Request encode them and set the content type.
  const r = new Request("http://body.invalid/", { method: "POST", body });
  const type = r.headers.get("content-type");
  if (type && !headers.has("content-type")) headers.set("content-type", type);
  return r.arrayBuffer();
}

export function backend(app: BackendApp, options: BackendOptions = {}): Backend {
  const target = options.target === undefined ? {} : { target: options.target };
  const call = (method: string, arg: unknown, signal?: AbortSignal | null) => {
    const opts: CallOptions = {};
    if (signal) opts.signal = signal;
    if (options.timeoutMs !== undefined) opts.timeoutMs = options.timeoutMs;
    return app.with(opts).call("host", method, arg);
  };
  return {
    async fetch(input, init = {}) {
      const req = input instanceof Request ? input : undefined;
      const headers = new Headers(init.headers ?? req?.headers);
      const method = (init.method ?? req?.method ?? "GET").toUpperCase();
      let body: WireBody | undefined;
      if (method !== "GET" && method !== "HEAD") {
        if (init.body !== undefined) body = await bodyOf(init.body, headers);
        else if (req?.body) body = await req.arrayBuffer();
      }
      const wire: FetchRequest = { ...target, method, path: pathOf(input), headers: [...headers] };
      if (body !== undefined) wire.body = body;
      const r = (await call(FETCH_METHOD, wire, init.signal ?? req?.signal)) as FetchResponse;
      const res = new Response(NULL_BODY.has(r.status) || method === "HEAD" ? null : r.body, { status: r.status, statusText: r.statusText, headers: r.headers });
      return res;
    },
    async token(opts = {}) {
      const arg: TokenRequest = { ...target };
      if (opts.scope !== undefined) arg.scope = opts.scope;
      return (await call(TOKEN_METHOD, arg)) as DirectToken;
    },
  };
}
