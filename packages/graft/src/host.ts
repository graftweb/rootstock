/*
 * The host side: register rootstock.fetch (and, if allowed, rootstock.token) on a Graft host. The source app of
 * every request is the router's ctx.caller; nothing the app sends can change it.
 */
import { GraftError, type CallContext, type ExposeOptions } from "@graftweb/host";
import { APP_VERSION_HEADER, RESERVED_HEADER_PREFIX, isAppId, type ApiDescription, type AppDescription, type ErrorBody, type HostScopes } from "@graftweb/rootstock-protocol";
import { FETCH_METHOD, TOKEN_METHOD, type DirectToken, type FetchRequest, type FetchResponse, type TokenRequest, type WireBody } from "./wire.js";

export * from "./wire.js";
export * from "./install.js";

/** What rootstockProxy needs of a Graft host. */
export interface ProxyHost {
  expose(name: string, fn: (...args: any[]) => unknown, opts?: ExposeOptions): () => void;
}

/** A token as POST /v1/token returns it, or just the access token (then cached for a minute). */
export type TokenResult = { access_token: string; expires_in?: number } | string;

export interface TokenParams {
  /** The calling app, from ctx.caller. The host backend signs it into the assertion as azp, with via "graft". */
  azp: string;
  /** The app whose backend is called; the token's audience is "app:<target>". */
  target: string;
  /**
   * Scopes the app asked for, space separated. Untrusted input from the app: the host backend may only use it to
   * narrow the token (the exchange's scope parameter), never as the user's ceiling in the assertion.
   */
  scope?: string;
}

/** A 403 from the gateway or a backend, for onDenied. */
export interface Denial {
  /** The calling app. */
  azp: string;
  /** The backend that was called. */
  target: string;
  /** options.user() when the request was sent. */
  user?: string;
  /** The response as the gateway sent it. Its body is a copy: reading it does not change what the app gets. */
  response: Response;
  /** The Rootstock error in the body (E_FORBIDDEN, E_SCOPE_NOT_GRANTED, E_CONSENT_REQUIRED, …), if it has one. */
  error?: ErrorBody["error"];
}

/** Which tokens invalidate() drops: every field given must match; {} drops them all. */
export interface TokenFilter {
  azp?: string;
  target?: string;
  user?: string;
}

export interface RootstockProxyOptions {
  /** The tenant's base URL on the gateway: "https://rs.example.com/<tenant>". */
  gateway: string;
  /**
   * Get an access token from the host backend: it checks the host's session, signs a user assertion with azp and
   * target (the ceiling is what the host decides for the user, not params.scope), and exchanges it at
   * POST /v1/token. Tokens are cached per (user, azp, target, scope) until 30 s before expiry.
   */
  getToken(params: TokenParams): Promise<TokenResult>;
  /**
   * The signed-in user, as part of the token cache key, so that a token is never reused for another user. Without
   * it, call clear() whenever the session changes.
   */
  user?: () => string | null | undefined;
  /** Which apps may call rootstock.fetch. Default "*". */
  allow?: ExposeOptions["allow"];
  /**
   * Which (azp, target) pairs may get a token of their own with rootstock.token, to reach the gateway directly
   * (large uploads, low latency). The host must then allow the gateway's origin in the app's connect-src.
   * Default: none, and rootstock.token is not registered.
   */
  direct?: boolean | ((params: TokenParams) => boolean);
  /**
   * Called when a request is refused with 403: the token lacks a permission (not granted, beyond the user's ceiling,
   * no consent). The host may ask the user, change what it signs for them, and answer "retry": the cached tokens of
   * (user, azp, target) are dropped and the request is sent once more with a new token from getToken. "pass", or
   * nothing, gives the 403 to the app. A request whose body is a stream sent as a stream (streamUploads) is not
   * retried. The call waits for onDenied, within its deadline.
   */
  onDenied?: (denial: Denial) => "retry" | "pass" | void | Promise<"retry" | "pass" | void>;
  /** Largest request body buffered from a stream, in bytes. Default 32 MiB. */
  maxUploadBytes?: number;
  /** Send request streams as streams (needs fetch upload streaming). Default false: they are buffered. */
  streamUploads?: boolean;
  fetch?: typeof fetch;
}

/** Headers an app may not set: credentials, hop-by-hop, and everything the platform reserves. */
const BLOCKED = new Set(["authorization", "cookie", "host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "te", "trailer", "proxy-authorization", APP_VERSION_HEADER.toLowerCase()]);
const METHOD = /^[A-Za-z]{1,16}$/;
const MIN_TTL_MS = 30_000;

interface Cached {
  token: string;
  expiresAt: number;
}

interface Key {
  user: string;
  azp: string;
  target: string;
}

export interface RootstockProxy {
  /** Drop cached tokens. Call it when the host's session changes (sign-in, sign-out, another user), unless options.user is set. */
  clear(): void;
  /**
   * Drop the cached tokens that match, and forget tokens being fetched for them: the next request gets a new one.
   * Call it when what the host signs for a user changes (a consent given or withdrawn, a role changed).
   */
  invalidate(filter?: TokenFilter): void;
  /** Unregister the methods. */
  dispose(): void;
}

function denied(message: string, hint?: string): GraftError {
  return new GraftError("E_ACCESS_DENIED", message, hint ? { hint } : {});
}

function callerApp(ctx: CallContext): string {
  const c = ctx.caller;
  if (c.kind !== "app") throw denied("only apps call " + FETCH_METHOD + "; the host calls the gateway itself");
  return c.appId;
}

async function readCapped(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new GraftError("E_MESSAGE_TOO_LARGE", "the request body is over " + max + " bytes", { hint: "Use rootstock.token for large uploads, if the host allows it." });
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

export function rootstockProxy(host: ProxyHost, options: RootstockProxyOptions): RootstockProxy {
  const base = options.gateway.replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const maxUpload = options.maxUploadBytes ?? 32 * 1024 * 1024;
  const cache = new Map<string, Cached>();
  const pending = new Map<string, Promise<Cached>>();
  const keys = new Map<string, Key>();

  const token = (p: TokenParams, fresh = false): Promise<Cached> => {
    const user = options.user?.() ?? "";
    const key = JSON.stringify([user, p.azp, p.target, p.scope ?? ""]);
    const hit = cache.get(key);
    if (!fresh && hit && hit.expiresAt - MIN_TTL_MS > Date.now()) return Promise.resolve(hit);
    const inflight = pending.get(key);
    if (inflight && !fresh) return inflight;
    keys.set(key, { user, azp: p.azp, target: p.target });
    const next: Promise<Cached> = options
      .getToken(p)
      .then((t) => {
        const c: Cached = typeof t === "string" ? { token: t, expiresAt: Date.now() + 90_000 } : { token: t.access_token, expiresAt: Date.now() + (t.expires_in ?? 90) * 1000 };
        // Not if it was invalidated (or replaced by a fresh one) while it was being fetched.
        if (pending.get(key) === next) cache.set(key, c);
        return c;
      })
      .catch((e: unknown) => {
        throw e instanceof GraftError ? e : new GraftError("E_REMOTE", "the host could not get a Rootstock token: " + ((e as Error)?.message ?? String(e)), { cause: e });
      })
      .finally(() => {
        if (pending.get(key) === next) pending.delete(key);
      });
    pending.set(key, next);
    return next;
  };

  const invalidate = (filter: TokenFilter = {}) => {
    for (const [key, k] of keys) {
      if ((filter.azp !== undefined && filter.azp !== k.azp) || (filter.target !== undefined && filter.target !== k.target) || (filter.user !== undefined && filter.user !== k.user)) continue;
      cache.delete(key);
      pending.delete(key);
      keys.delete(key);
    }
  };

  /** A 403 for onDenied: the body read once, a copy for the hook and one for the app. */
  const denial = async (res: Response, azp: string, target: string, user: string): Promise<{ answer: "retry" | "pass"; res: Response }> => {
    const bytes = new Uint8Array(await res.arrayBuffer());
    const copy = () => new Response(bytes.slice(), { status: res.status, statusText: res.statusText, headers: res.headers });
    let error: ErrorBody["error"] | undefined;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<ErrorBody>;
      if (parsed?.error && typeof parsed.error.code === "string") error = parsed.error;
    } catch {
      // Not a Rootstock error body.
    }
    const d: Denial = { azp, target, response: copy() };
    if (user) d.user = user;
    if (error) d.error = error;
    const answer = (await options.onDenied!(d)) === "retry" ? "retry" : "pass";
    return { answer, res: copy() };
  };

  const targetOf = (azp: string, target: unknown): string => {
    const t = target ?? azp;
    if (typeof t !== "string" || !isAppId(t)) throw denied("target must be an app id");
    return t;
  };

  const urlFor = (target: string, path: unknown): string => {
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) throw denied("path must start with a single \"/\"");
    const prefix = base + "/" + target;
    const url = new URL(prefix + path);
    const root = new URL(prefix + "/");
    if (url.origin !== root.origin || !(url.pathname + "/").startsWith(root.pathname)) throw denied("path must stay within the backend");
    return url.href;
  };

  const fetchImpl = async (req: FetchRequest, ctx: CallContext): Promise<FetchResponse> => {
    const azp = callerApp(ctx);
    if (!req || typeof req !== "object") throw denied("rootstock.fetch takes { target?, method?, path, headers?, body? }");
    const target = targetOf(azp, req.target);
    const url = urlFor(target, req.path);
    const method = (req.method ?? "GET").toUpperCase();
    if (!METHOD.test(method) || method === "CONNECT" || method === "TRACE") throw denied("method " + method + " is not allowed");
    const headers = new Headers();
    for (const pair of Array.isArray(req.headers) ? req.headers : []) {
      if (!Array.isArray(pair) || typeof pair[0] !== "string" || typeof pair[1] !== "string") continue;
      const name = pair[0].toLowerCase();
      if (BLOCKED.has(name) || name.startsWith(RESERVED_HEADER_PREFIX) || name.startsWith("proxy-") || name.startsWith("sec-")) continue;
      headers.append(name, pair[1]);
    }
    if (ctx.callerVersion) headers.set(APP_VERSION_HEADER, ctx.callerVersion);
    let body: WireBody | undefined = method === "GET" || method === "HEAD" ? undefined : (req.body ?? undefined);
    const streaming = typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
    if (streaming && !options.streamUploads) body = await readCapped(body as ReadableStream<Uint8Array>, maxUpload);
    const send = async (fresh: boolean) => {
      const t = await token({ azp, target }, fresh);
      headers.set("authorization", "Bearer " + t.token);
      const init: RequestInit & { duplex?: "half" } = { method, headers, signal: ctx.signal, redirect: "manual" };
      if (body !== undefined && body !== null) init.body = body as BodyInit;
      if (streaming && options.streamUploads) init.duplex = "half";
      try {
        return await doFetch(url, init);
      } catch (e) {
        if (ctx.signal.aborted) throw new GraftError("E_ABORTED", "the call was aborted");
        throw new GraftError("E_REMOTE", "the gateway is unreachable: " + ((e as Error)?.message ?? String(e)), { cause: e });
      }
    };
    const replayable = !(streaming && options.streamUploads);
    let res = await send(false);
    // An expired or revoked token: get a new one once, if the body can be sent again.
    if (res.status === 401 && replayable) {
      await res.body?.cancel();
      res = await send(true);
    }
    // A missing permission: the host may get it (ask the user) and retry once with a new token.
    if (res.status === 403 && options.onDenied && replayable) {
      const user = options.user?.() ?? "";
      const d = await denial(res, azp, target, user);
      res = d.res;
      if (d.answer === "retry") {
        invalidate({ azp, target, user });
        res = await send(true);
      }
    }
    const nullBody = method === "HEAD" || [101, 204, 205, 304].includes(res.status);
    return { status: res.status, statusText: res.statusText, headers: [...res.headers], body: nullBody ? null : res.body };
  };

  const allow = options.allow ?? "*";
  const offs = [
    host.expose(FETCH_METHOD, fetchImpl, {
      allow,
      description:
        "Call the app's backend on Rootstock (or another app's, with target). Returns { status, statusText, headers, body }; the body streams. The host vouches for the calling app. Apps use backend(app).fetch from @graftweb/rootstock-graft/app.",
      schema: {
        params: [
          {
            type: "object",
            required: ["path"],
            properties: { target: { type: "string" }, method: { type: "string" }, path: { type: "string" }, headers: { type: "array" }, body: {} },
          },
        ],
        returns: { type: "object", title: "{ status, statusText, headers, body }" },
      },
    }),
  ];
  if (options.direct) {
    const may = typeof options.direct === "function" ? options.direct : () => true;
    const tokenImpl = async (req: TokenRequest | undefined, ctx: CallContext): Promise<DirectToken> => {
      const azp = callerApp(ctx);
      const p: TokenParams = { azp, target: targetOf(azp, req?.target) };
      if (typeof req?.scope === "string") p.scope = req.scope;
      if (!may(p)) throw denied("the host does not allow " + azp + " direct access to " + p.target, "Use rootstock.fetch.");
      const t = await token(p);
      return { access_token: t.token, token_type: "Bearer", expires_in: Math.max(0, Math.floor((t.expiresAt - Date.now()) / 1000)), url: base + "/" + p.target };
    };
    offs.push(
      host.expose(TOKEN_METHOD, tokenImpl, {
        allow,
        description: "A short-lived Rootstock access token for the calling app, and the backend's URL, to call it directly.",
        schema: { params: [{ type: "object", properties: { target: { type: "string" }, scope: { type: "string" } } }], returns: { type: "object", title: "{ access_token, token_type, expires_in, url }" } },
      }),
    );
  }
  return {
    clear: () => invalidate(),
    invalidate,
    dispose: () => {
      for (const off of offs) off();
      invalidate();
    },
  };
}

/** What describeForAI needs of a Graft host. */
export interface DescribeHost {
  describeForAI(opts?: { forApp?: string }): string;
}

export interface DescribeOptions {
  forApp?: string;
  /**
   * The backends to describe: GET /v1/apps/{id}/describe on the admin API, through the host backend. Called with
   * forApp (or nothing for the host); return undefined when the app has no backend.
   */
  describe(appId: string | undefined): Promise<AppDescription | AppDescription[] | undefined>;
  /**
   * The host backend's API as backends call it with env.RS.host(): its scopes (GET /v1/host-scopes) and its
   * description (GET /v1/host-api), through the host backend. Leave it out, or return undefined, for no such section.
   */
  host?(): Promise<HostDescription | undefined>;
}

/** What describeForAI says about the host backend's API. */
export interface HostDescription {
  scopes?: HostScopes;
  api?: ApiDescription;
}

/** Markdown lines for an API description: its endpoints (OpenAPI) or its text. */
function apiLines(api: ApiDescription | undefined): string[] {
  if (api?.format === "markdown") return ["", api.text.trim()];
  if (api?.format !== "openapi") return [];
  const lines = ["", "Endpoints:", ""];
  const paths = (api.document as { paths?: Record<string, Record<string, { summary?: string }>> }).paths ?? {};
  for (const [path, ops] of Object.entries(paths)) {
    for (const [m, op] of Object.entries(ops)) if (/^(get|put|post|delete|patch|head|options)$/.test(m)) lines.push("- `" + m.toUpperCase() + " " + path + "`" + (op?.summary ? ": " + op.summary : ""));
  }
  return lines;
}

/** Markdown for an AI prompt: the host backend's scopes and API, and how a backend calls it. */
export function describeHostMarkdown(d: HostDescription): string {
  const lines = ["## Host API (Rootstock)", ""];
  lines.push("Call it from the app's backend worker: `const res = await env.RS.host().fetch(\"/path\", init)`; res is a standard Response. For the user of the request, within what the user and the app's grant allow; `env.RS.host({ as: \"app\" })` uses the app's own permissions (cron, queues).");
  lines.push("Ask for a scope in rootstock.json as `host:<scope>` (auth.requests.app, or auth.requests.delegate for the user's).");
  const scopes = Object.entries(d.scopes ?? {});
  if (scopes.length) {
    lines.push("", "Scopes:", "");
    for (const [name, s] of scopes) lines.push("- `host:" + name + "`" + (s.description ? ": " + s.description : "") + (s.principals ? " (" + s.principals.join(", ") + ")" : ""));
  }
  lines.push(...apiLines(d.api));
  return lines.join("\n");
}

/** Markdown for an AI prompt: a backend's version, scopes, public paths and API, and how an app calls it. */
export function describeBackendMarkdown(d: AppDescription): string {
  const lines = ["### " + d.appId + " " + d.version, ""];
  lines.push("Call it from the app: `const res = await backend(app).fetch(\"/path\", init)` (`import { backend } from \"@graftweb/rootstock-graft/app\"`); res is a standard Response.");
  lines.push("For another app's backend: `backend(app, { target: \"" + d.appId + "\" })`.");
  if (!d.deployment) lines.push("", "No deployment is active: requests fail with E_NO_DEPLOYMENT.");
  const scopes = Object.entries(d.scopes);
  if (scopes.length) {
    lines.push("", "Scopes (what a caller may be allowed to do):", "");
    for (const [name, s] of scopes) lines.push("- `" + name + "`" + (s.description ? ": " + s.description : "") + (s.principals ? " (" + s.principals.join(", ") + ")" : ""));
  }
  if (d.public?.length) lines.push("", "Public paths (no credentials): " + d.public.map((p) => "`" + p + "`").join(", "));
  lines.push(...apiLines(d.api));
  return lines.join("\n");
}

/** host.describeForAI with sections on the Rootstock backends the app (or the host) can call, and on the host's API. */
export async function describeForAI(host: DescribeHost, options: DescribeOptions): Promise<string> {
  const text = host.describeForAI(options.forApp ? { forApp: options.forApp } : {});
  const [found, own] = await Promise.all([options.describe(options.forApp), options.host?.()]);
  const list = found === undefined ? [] : Array.isArray(found) ? found : [found];
  const sections: string[] = [];
  if (list.length) sections.push("## Backends (Rootstock)\n\n" + list.map(describeBackendMarkdown).join("\n\n"));
  if (own && (own.api || Object.keys(own.scopes ?? {}).length)) sections.push(describeHostMarkdown(own));
  if (!sections.length) return text;
  return text.trimEnd() + "\n\n" + sections.join("\n\n") + "\n";
}
