/*
 * The HTTP part of auth: token exchange, JWKS, the operator API and auth's part of the admin API.
 */
import { RootstockError, isAppId, jwkAlg, DIGEST_PATTERN, LOCATION_HINTS, MAX_HOST_API_BYTES, TENANT_ID_PATTERN, DEFAULT_TENANT_AUTH_POLICY } from "@graftweb/rootstock-protocol";
import type { ApiDescription, AppGrant, AppGrantInput, HostScopes, LocationHint, Permission, ScopeDeclaration, ScopePrincipal, TenantAuthPolicy, TenantLocation, TenantRegistration, UserConsent } from "@graftweb/rootstock-protocol";
import { rememberLocation } from "../objects.js";
import type { AuthImpl } from "./auth.js";
import { MAX_NAMED_CEILINGS, MAX_SCOPE_BYTES, requestIdOf } from "./auth.js";
import { CEILING_NAME, SCOPE_NAME, authRequests, parseNamedCeiling } from "./scopes.js";
import type { StoredConsent } from "./store.js";

const SCOPE_PRINCIPALS: readonly ScopePrincipal[] = ["user", "app", "host", "anonymous"];
/** Most apps one revocation names. */
const MAX_REVOKE_APPS = 100;

function invalid(message: string, detail?: Record<string, unknown>): RootstockError {
  return new RootstockError("E_REQUEST_INVALID", message, detail);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

async function jsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw invalid("the body must be JSON");
  }
}

export function parsePermissions(v: unknown, path: string): Permission[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw invalid(`${path} must be an array`);
  return v.map((p, i) => {
    if (!isObject(p) || typeof p.resource !== "string" || p.resource === "" || !Array.isArray(p.access) || !p.access.every((a) => typeof a === "string" && a !== "")) {
      throw invalid(`${path}[${i}] must be { resource: string, access: string[] }`);
    }
    return { resource: p.resource, access: [...(p.access as string[])] };
  });
}

function optionalString(v: unknown, path: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw invalid(`${path} must be a string`);
  return v;
}

export function parsePolicy(v: unknown): Partial<TenantAuthPolicy> {
  if (v === undefined) return {};
  if (!isObject(v)) throw invalid("policy must be an object");
  const out: Partial<TenantAuthPolicy> = {};
  for (const [k, val] of Object.entries(v)) {
    const def = (DEFAULT_TENANT_AUTH_POLICY as unknown as Record<string, unknown>)[k];
    if (def === undefined) throw invalid(`unknown policy field ${k}`);
    if (typeof val !== typeof def) throw invalid(`policy.${k} must be a ${typeof def}`);
    if (typeof val === "number" && !(Number.isFinite(val) && val > 0)) throw invalid(`policy.${k} must be a positive number`);
    (out as Record<string, unknown>)[k] = val;
  }
  return out;
}

function parseUrl(v: unknown, path: string): string | undefined {
  const s = optionalString(v, path);
  if (s === undefined) return undefined;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw invalid(`${path} must be a URL`);
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw invalid(`${path} must be https (http only for localhost)`);
  return s;
}

export function parseRegistration(v: unknown): TenantRegistration {
  if (!isObject(v)) throw invalid("the body must be an object");
  const issuer = optionalString(v.issuer, "issuer");
  if (!issuer) throw invalid("issuer is required");
  const jwksUri = parseUrl(v.jwksUri, "jwksUri");
  const hostUrl = parseUrl(v.hostUrl, "hostUrl");
  let jwks: TenantRegistration["jwks"];
  if (v.jwks !== undefined) {
    if (!isObject(v.jwks) || !Array.isArray(v.jwks.keys)) throw invalid("jwks must be { keys: JWK[] }");
    const keys = v.jwks.keys.map((k, i) => {
      if (!isObject(k) || jwkAlg(k as unknown as JsonWebKey) === undefined || "d" in k) throw invalid(`jwks.keys[${i}] must be a public Ed25519 or P-256 key`);
      return k as unknown as JsonWebKey;
    });
    jwks = { keys };
  }
  if ((jwks === undefined) === (jwksUri === undefined)) throw invalid("give exactly one of jwks and jwksUri");
  const policy = parsePolicy(v.policy);
  let location: TenantLocation | undefined;
  if (v.location !== undefined) {
    const l = v.location;
    if (!isObject(l) || Object.keys(l).some((k) => k !== "hint")) throw invalid("location must be { hint? }");
    if (l.hint !== undefined && !(LOCATION_HINTS as readonly unknown[]).includes(l.hint)) throw invalid("location.hint must be one of " + LOCATION_HINTS.join(", "));
    location = l.hint !== undefined ? { hint: l.hint as LocationHint } : {};
  }
  return {
    issuer,
    ...(jwks ? { jwks } : {}),
    ...(jwksUri ? { jwksUri } : {}),
    ...(hostUrl ? { hostUrl } : {}),
    ...(Object.keys(policy).length > 0 ? { policy } : {}),
    ...(location ? { location } : {}),
  };
}

export function parseScopeDeclarations(v: unknown): HostScopes {
  if (!isObject(v)) throw invalid("the body must be an object of scope declarations");
  const out: Record<string, ScopeDeclaration> = {};
  for (const [name, d] of Object.entries(v)) {
    if (!SCOPE_NAME.test(name)) throw invalid(`${name} is not a scope name`);
    if (!isObject(d)) throw invalid(`${name} must be an object`);
    const description = optionalString(d.description, `${name}.description`);
    let principals: ScopePrincipal[] | undefined;
    if (d.principals !== undefined) {
      if (!Array.isArray(d.principals) || !d.principals.every((p) => SCOPE_PRINCIPALS.includes(p as ScopePrincipal))) {
        throw invalid(`${name}.principals must list ${SCOPE_PRINCIPALS.join(", ")}`);
      }
      principals = d.principals as ScopePrincipal[];
    }
    out[name] = { ...(description !== undefined ? { description } : {}), ...(principals ? { principals } : {}) };
  }
  return out;
}

/** The body of PUT /v1/host-api: { format: "openapi", document } or { format: "markdown", text }. */
export function parseApiDescription(v: unknown): ApiDescription {
  if (isObject(v) && v.format === "openapi") {
    if (!isObject(v.document)) throw invalid("document must be an OpenAPI document (a JSON object)");
    if (typeof v.document.openapi !== "string") throw invalid("document.openapi must be the OpenAPI version, such as \"3.1.0\"");
    return { format: "openapi", document: v.document };
  }
  if (isObject(v) && v.format === "markdown") {
    if (typeof v.text !== "string" || v.text.trim() === "") throw invalid("text must be a non-empty string");
    return { format: "markdown", text: v.text };
  }
  throw invalid("the body must be { format: \"openapi\", document } or { format: \"markdown\", text }");
}

/** A grant as PUT /grant takes it: E_REQUEST_INVALID for anything else. */
export function parseGrantInput(body: unknown): AppGrantInput {
  if (!isObject(body)) throw invalid("the grant must be an object");
  if (body.offline !== undefined && typeof body.offline !== "boolean") throw invalid("offline must be a boolean");
  // Before 0.2.0 the fields were appPermissions and delegable: refuse them rather than read an empty grant.
  if ("appPermissions" in body || "delegable" in body) throw invalid("appPermissions and delegable are now app and delegate");
  const grant: AppGrantInput = { app: parsePermissions(body.app, "app"), delegate: parsePermissions(body.delegate, "delegate"), offline: body.offline === true };
  for (const k of ["basedOnManifest", "note", "decidedBy"] as const) {
    const v = optionalString(body[k], k);
    if (v !== undefined) grant[k] = v;
  }
  return grant;
}

/** The If-Match revision: a number, optionally quoted or weak. */
export function ifMatchRevision(request: Request): number | undefined {
  const h = request.headers.get("if-match");
  if (h === null) return undefined;
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(h.trim());
  if (!m) throw invalid("If-Match must be the grant's revision");
  return Number(m[1]);
}

function json(value: unknown, init: ResponseInit = {}): Response {
  return Response.json(value, init);
}

function publicConsent(c: StoredConsent): UserConsent {
  const { recordedAt: _r, ...rest } = c;
  return rest;
}

function segment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw invalid("malformed path");
  }
}

function appIdOf(s: string): string {
  const id = segment(s);
  if (!isAppId(id)) throw invalid(`${id} is not an app id`);
  return id;
}

function userIdOf(s: string): string {
  const id = segment(s);
  if (id === "" || id.length > 256) throw invalid("a user id has 1–256 characters");
  return id;
}

async function readForm(request: Request): Promise<Record<string, string>> {
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = await jsonBody(request);
    if (!isObject(body)) throw invalid("the body must be an object");
    return Object.fromEntries(Object.entries(body).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  }
  const form = new URLSearchParams(await request.text());
  return Object.fromEntries(form);
}

/** Routes auth owns; undefined for any other path. Errors become RootstockError responses. */
export async function handleApi(auth: AuthImpl, request: Request, url: URL): Promise<Response | undefined> {
  const route = match(request.method, url.pathname);
  if (!route) return undefined;
  const requestId = requestIdOf(request);
  try {
    return await route(auth, request);
  } catch (e) {
    if (e instanceof RootstockError) {
      const res = e.toResponse(requestId);
      if (e.status === 401) res.headers.set("WWW-Authenticate", "Bearer");
      return res;
    }
    throw e;
  }
}

type Handler = (auth: AuthImpl, request: Request) => Promise<Response>;

function match(method: string, path: string): Handler | undefined {
  if (path === "/.well-known/jwks.json") return method === "GET" ? jwksRoute : notAllowed;
  if (path === "/v1/token") return method === "POST" ? tokenRoute : notAllowed;
  let m = /^\/v1\/tenants\/([^/]+)$/.exec(path);
  if (m) return tenantRoute(method, segment(m[1]!));
  m = /^\/v1\/apps\/([^/]+)\/packages\/([^/]+)\/auth-requests$/.exec(path);
  if (m) return method === "GET" ? packageAuthRequestsRoute(m[1]!, m[2]!) : notAllowed;
  m = /^\/v1\/apps\/([^/]+)\/(grant|auth-requests)$/.exec(path);
  if (m) return m[2] === "grant" ? grantRoute(method, m[1]!) : method === "GET" ? authRequestsRoute(m[1]!) : notAllowed;
  m = /^\/v1\/users\/([^/]+)\/consents\/([^/]+)$/.exec(path);
  if (m) return consentRoute(method, m[1]!, m[2]!);
  m = /^\/v1\/users\/([^/]+)\/revoke$/.exec(path);
  if (m) return method === "POST" ? revokeRoute(m[1]!) : notAllowed;
  m = /^\/v1\/users\/([^/]+)\/ceiling-changed$/.exec(path);
  if (m) return method === "POST" ? ceilingChangedRoute(m[1]!) : notAllowed;
  if (path === "/v1/host-scopes") return method === "GET" || method === "PUT" ? hostScopesRoute : notAllowed;
  if (path === "/v1/host-api") return method === "GET" || method === "PUT" || method === "DELETE" ? hostApiRoute : notAllowed;
  if (path === "/v1/policy") return method === "GET" || method === "PUT" ? policyRoute : notAllowed;
  if (path === "/v1/ceilings") return method === "GET" ? ceilingsRoute : notAllowed;
  m = /^\/v1\/ceilings\/([^/]+)$/.exec(path);
  if (m) return ceilingRoute(method, m[1]!);
  return undefined;
}

const notAllowed: Handler = async () => json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405 });

const jwksRoute: Handler = async (auth) => json(await auth.keys.jwks(), { headers: { "cache-control": "public, max-age=300" } });

const tokenRoute: Handler = async (auth, request) => {
  const res = await auth.exchange(await readForm(request));
  return json(
    { access_token: res.access_token, issued_token_type: "urn:ietf:params:oauth:token-type:access_token", token_type: "Bearer", expires_in: res.expires_in, scope: res.scope },
    { headers: { "cache-control": "no-store" } },
  );
};

function tenantRoute(method: string, tenantId: string): Handler {
  return async (auth, request) => {
    auth.operator(request);
    if (!TENANT_ID_PATTERN.test(tenantId)) throw invalid(`${tenantId} is not a tenant id`);
    if (method === "PUT") {
      const reg = parseRegistration(await jsonBody(request));
      // Known before the tenant's objects are first used, so that they are created where it says.
      rememberLocation(tenantId, reg.location?.hint);
      if (!(await auth.backend.platform().claimIssuer(reg.issuer, tenantId))) throw new RootstockError("E_CONFLICT", "another tenant registered this issuer");
      const { tenant, previousIssuer } = await auth.backend.tenant(tenantId).putTenant(tenantId, reg, auth.now());
      if (previousIssuer !== undefined && previousIssuer !== reg.issuer) await auth.backend.platform().releaseIssuer(previousIssuer, tenantId);
      await auth.tenantPlaced(tenantId, reg.location);
      return json(tenant);
    }
    // Asking a tenant's object creates it, where the request happens to be: not before the tenant is registered (its location).
    if ((method === "GET" || method === "DELETE") && !(await auth.backend.platform().tenantIds()).includes(tenantId)) {
      throw new RootstockError("E_NOT_FOUND", `no tenant ${tenantId}`);
    }
    const state = auth.backend.tenant(tenantId);
    if (method === "GET") {
      const t = await state.getTenant();
      if (!t) throw new RootstockError("E_NOT_FOUND", `no tenant ${tenantId}`);
      return json(t);
    }
    if (method === "DELETE") {
      const { issuer } = await state.deleteTenant();
      if (issuer === undefined) throw new RootstockError("E_NOT_FOUND", `no tenant ${tenantId}`);
      await auth.backend.platform().releaseIssuer(issuer, tenantId);
      await auth.tenantDeleted(tenantId);
      return new Response(null, { status: 204 });
    }
    return notAllowed(auth, request);
  };
}

function grantRoute(method: string, rawAppId: string): Handler {
  return async (auth, request) => {
    const { tenantId } = await auth.admin(request);
    const appId = appIdOf(rawAppId);
    const state = auth.backend.tenant(tenantId);
    if (method === "GET") {
      const g = await state.getGrant(appId);
      if (!g) throw new RootstockError("E_NOT_FOUND", `no grant for ${appId}`);
      return json(g, { headers: { etag: `"${g.revision}"` } });
    }
    if (method === "PUT") {
      const g = await auth.grants.put(tenantId, appId, parseGrantInput(await jsonBody(request)), ifMatchRevision(request));
      return json(g, { headers: { etag: `"${g.revision}"` } });
    }
    if (method === "DELETE") {
      if (!(await state.deleteGrant(appId))) throw new RootstockError("E_NOT_FOUND", `no grant for ${appId}`);
      return new Response(null, { status: 204 });
    }
    return notAllowed(auth, request);
  };
}

function authRequestsRoute(rawAppId: string): Handler {
  return async (auth, request) => {
    const { tenantId } = await auth.admin(request);
    const appId = appIdOf(rawAppId);
    const manifest = await auth.manifestOf(tenantId, appId);
    if (!manifest) throw new RootstockError("E_NO_DEPLOYMENT", `${appId} has no active deployment`);
    return json(await authRequests(manifest, await auth.backend.tenant(tenantId).getGrant(appId)));
  };
}

function packageAuthRequestsRoute(rawAppId: string, rawDigest: string): Handler {
  return async (auth, request) => {
    const { tenantId } = await auth.admin(request);
    const appId = appIdOf(rawAppId);
    const digest = segment(rawDigest);
    if (!DIGEST_PATTERN.test(digest)) throw invalid("a package is named by its digest (64 lowercase hex digits)");
    const manifest = await auth.packageManifestOf(tenantId, appId, digest);
    if (!manifest) throw new RootstockError("E_NOT_FOUND", "no package with this digest for this app", { digest });
    // The package's own id: the grant of the app it is for (a draft's package is checked against the app's grant).
    return json(await authRequests({ ...manifest, id: appId }, await auth.backend.tenant(tenantId).getGrant(appId)));
  };
}

function consentRoute(method: string, rawUserId: string, rawAppId: string): Handler {
  return async (auth, request) => {
    const { tenantId } = await auth.admin(request);
    const userId = userIdOf(rawUserId);
    const appId = appIdOf(rawAppId);
    const state = auth.backend.tenant(tenantId);
    if (method === "GET") {
      const c = await state.getConsent(userId, appId);
      if (!c) throw new RootstockError("E_NOT_FOUND", "no such consent");
      return json(publicConsent(c));
    }
    if (method === "PUT") {
      const body = await jsonBody(request);
      if (!isObject(body)) throw invalid("the body must be an object");
      if (body.offline !== undefined && typeof body.offline !== "boolean") throw invalid("offline must be a boolean");
      if (body.expiresAt !== undefined && (typeof body.expiresAt !== "number" || !Number.isFinite(body.expiresAt))) throw invalid("expiresAt must be epoch milliseconds");
      const c = await state.putConsent(
        {
          tenantId,
          userId,
          appId,
          scopes: parsePermissions(body.scopes, "scopes"),
          offline: body.offline === true,
          ...(typeof body.expiresAt === "number" ? { expiresAt: body.expiresAt } : {}),
          recordedAt: auth.now(),
        },
        crypto.randomUUID(),
      );
      return json(publicConsent(c));
    }
    if (method === "DELETE") {
      if (!(await state.deleteConsent(userId, appId))) throw new RootstockError("E_NOT_FOUND", "no such consent");
      return new Response(null, { status: 204 });
    }
    return notAllowed(auth, request);
  };
}

/** POST /v1/users/{userId}/ceiling-changed { at? }: offline consents recorded before `at` (default now) need renewing. */
function ceilingChangedRoute(rawUserId: string): Handler {
  return async (auth, request) => {
    const { tenantId } = await auth.admin(request);
    const userId = userIdOf(rawUserId);
    const text = await request.text();
    let at = auth.now();
    if (text.trim() !== "") {
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw invalid("the body must be JSON");
      }
      if (!isObject(body)) throw invalid("the body must be an object");
      if (body.at !== undefined) {
        if (typeof body.at !== "number" || !Number.isFinite(body.at)) throw invalid("at must be epoch milliseconds");
        at = body.at;
      }
    }
    await auth.backend.tenant(tenantId).ceilingChanged(userId, at);
    return json({ userId, at });
  };
}

function revokeRoute(rawUserId: string): Handler {
  return async (auth, request) => {
    const { tenantId } = await auth.admin(request);
    const userId = userIdOf(rawUserId);
    const text = await request.text();
    let before = auth.now();
    let apps: string[] | undefined;
    if (text.trim() !== "") {
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw invalid("the body must be JSON");
      }
      if (!isObject(body)) throw invalid("the body must be an object");
      if (body.before !== undefined) {
        if (typeof body.before !== "number" || !Number.isFinite(body.before)) throw invalid("before must be epoch milliseconds");
        before = body.before;
      }
      if (body.apps !== undefined) {
        if (!Array.isArray(body.apps) || body.apps.length === 0 || body.apps.length > MAX_REVOKE_APPS || !body.apps.every((a) => typeof a === "string" && isAppId(a))) {
          throw invalid(`apps must be a list of 1 to ${MAX_REVOKE_APPS} app ids`);
        }
        apps = [...new Set(body.apps as string[])];
      }
    }
    await auth.backend.tenant(tenantId).revokeUser(userId, before, apps);
    return json({ userId, before, ...(apps ? { apps } : {}) });
  };
}

const hostScopesRoute: Handler = async (auth, request) => {
  const { tenantId } = await auth.admin(request);
  const state = auth.backend.tenant(tenantId);
  if (request.method === "GET") return json(await state.getHostScopes());
  return json(await state.putHostScopes(parseScopeDeclarations(await jsonBody(request))));
};

const hostApiRoute: Handler = async (auth, request) => {
  const { tenantId } = await auth.admin(request);
  const state = auth.backend.tenant(tenantId);
  if (request.method === "GET") {
    const api = await state.getHostApi();
    if (!api) throw new RootstockError("E_NOT_FOUND", "the host has not described its API");
    return json(api);
  }
  if (request.method === "DELETE") {
    if (!(await state.deleteHostApi())) throw new RootstockError("E_NOT_FOUND", "the host has not described its API");
    return new Response(null, { status: 204 });
  }
  const text = await request.text();
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_HOST_API_BYTES) throw invalid("the description has " + bytes + " bytes, over " + MAX_HOST_API_BYTES, { bytes, limit: MAX_HOST_API_BYTES });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw invalid("the body must be JSON");
  }
  return json(await state.putHostApi(parseApiDescription(body)));
};

const policyRoute: Handler = async (auth, request) => {
  const { tenantId } = await auth.admin(request);
  const state = auth.backend.tenant(tenantId);
  if (request.method === "GET") return json(await state.getPolicy());
  return json(await state.putPolicy(parsePolicy(await jsonBody(request))));
};

const ceilingsRoute: Handler = async (auth, request) => {
  const { tenantId } = await auth.admin(request);
  return json({ items: await auth.backend.tenant(tenantId).listCeilings() });
};

function ceilingRoute(method: string, rawName: string): Handler {
  return async (auth, request) => {
    const { tenantId } = await auth.admin(request);
    const name = segment(rawName);
    if (!CEILING_NAME.test(name)) throw invalid(`${name} is not a ceiling name (letters, digits, ".", "_", "-"; at most 64)`);
    const state = auth.backend.tenant(tenantId);
    if (method === "GET") {
      const c = await state.getCeiling(name);
      if (!c) throw new RootstockError("E_NOT_FOUND", `no named ceiling ${name}`);
      return json(c);
    }
    if (method === "PUT") {
      const body = await jsonBody(request);
      if (!isObject(body) || typeof body.scope !== "string") throw invalid("the body must be { scope: string }");
      const bytes = new TextEncoder().encode(body.scope).length;
      if (bytes > MAX_SCOPE_BYTES) throw invalid(`scope has ${bytes} bytes, over ${MAX_SCOPE_BYTES}`, { bytes, limit: MAX_SCOPE_BYTES });
      let entries: string[];
      try {
        entries = parseNamedCeiling(body.scope);
      } catch (e) {
        throw invalid((e as Error).message);
      }
      const written = await state.putCeiling({ name, scope: entries.join(" "), updatedAt: auth.now() }, MAX_NAMED_CEILINGS);
      if (!written) throw invalid(`a tenant has at most ${MAX_NAMED_CEILINGS} named ceilings`);
      return json(written);
    }
    if (method === "DELETE") {
      if (!(await state.deleteCeiling(name))) throw new RootstockError("E_NOT_FOUND", `no named ceiling ${name}`);
      return new Response(null, { status: 204 });
    }
    return notAllowed(auth, request);
  };
}
