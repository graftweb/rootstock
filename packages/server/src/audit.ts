/*
 * The audit log of a tenant: every admin API change that succeeded, appended to the tenant's
 * RegistryObject. The gateway records them all in one place (auditRequest), by route, so a new
 * admin endpoint is audited without its module doing anything; recordAudit is for changes the
 * platform makes on its own. GET /v1/audit reads the log.
 */
import { RootstockError, isAppId, type AuditActor, type AuditPage, type AuditSource } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "./env.js";
import type { AuditQuery, NewAuditEntry, RegistryObject } from "./control/registry.js";
import { safeDecode } from "./http.js";
import { clientIp } from "./ratelimit.js";
import { objectStub } from "./objects.js";

export type { NewAuditEntry } from "./control/registry.js";

const SOURCES: readonly AuditSource[] = ["admin", "platform", "app"];

/** Most entries one page returns. */
export const MAX_AUDIT_PAGE = 1000;

/** What a successful admin request was, for the audit log. */
export interface AuditRoute {
  action: string;
  appId?: string;
  target?: string;
  /** Facts to keep from the JSON answer. */
  detail?: (body: Record<string, unknown>) => Record<string, unknown>;
}

const pick =
  (...keys: string[]) =>
  (body: Record<string, unknown>) =>
    Object.fromEntries(keys.filter((k) => body[k] !== undefined).map((k) => [k === "id" ? "deployment" : k, body[k]]));

type Rule = [method: string, pattern: RegExp, action: string, detail?: AuditRoute["detail"]];

// Paths after /v1/apps/{appId}; group 1 of each pattern, if any, is the target.
const APP_RULES: Rule[] = [
  ["PUT", /^\/packages\/([^/]+)$/, "package.upload"],
  ["POST", /^\/deployments$/, "deployment.create", pick("id", "version", "digest", "grantRevision")],
  ["POST", /^\/rollback$/, "deployment.rollback", pick("id", "version", "digest")],
  ["POST", /^\/promote$/, "deployment.promote", pick("id", "version", "digest")],
  ["POST", /^\/restore$/, "deployment.restore", pick("id", "version", "digest", "restoredBefore")],
  ["DELETE", /^$/, "app.uninstall"],
  ["PUT", /^\/grant$/, "grant.put", pick("revision")],
  ["DELETE", /^\/grant$/, "grant.delete"],
  ["PUT", /^\/resources$/, "resources.put"],
  ["PUT", /^\/secrets\/([^/]+)$/, "secret.put", pick("fingerprint")],
  ["DELETE", /^\/secrets\/([^/]+)$/, "secret.delete"],
  ["POST", /^\/queues\/([^/]+)\/dead-letter\/replay$/, "queue.replay", pick("replayed")],
  ["DELETE", /^\/queues\/([^/]+)\/dead-letter$/, "queue.purge", pick("deleted")],
  ["GET", /^\/export$/, "data.export"],
  ["DELETE", /^\/data$/, "data.purge"],
  ["POST", /^\/import$/, "data.import"],
  ["POST", /^\/import\/finish$/, "data.import.finish"],
  ["DELETE", /^\/suspension$/, "app.resume"],
  ["PUT", /^\/rate-limits$/, "rate-limits.put", pick("limits")],
  ["DELETE", /^\/rate-limits$/, "rate-limits.delete"],
  ["POST", /^\/canary$/, "canary.end", (body) => ({ deployment: body.id, outcome: (body.canary as { outcome?: string } | undefined)?.outcome })],
];

// Other admin paths after /v1; group 1 is the target, group 2 (if any) the app.
const RULES: Rule[] = [
  ["PUT", /^\/users\/([^/]+)\/consents\/([^/]+)$/, "consent.put"],
  ["DELETE", /^\/users\/([^/]+)\/consents\/([^/]+)$/, "consent.delete"],
  ["POST", /^\/users\/([^/]+)\/revoke$/, "user.revoke", pick("before", "apps")],
  ["POST", /^\/users\/([^/]+)\/purge$/, "user.purge"],
  ["POST", /^\/users\/([^/]+)\/ceiling-changed$/, "user.ceiling-changed", pick("at")],
  ["PUT", /^\/host-scopes$/, "host-scopes.put"],
  ["PUT", /^\/host-api$/, "host-api.put"],
  ["DELETE", /^\/host-api$/, "host-api.delete"],
  ["PUT", /^\/policy$/, "policy.put"],
  ["POST", /^\/deployment-groups$/, "deployment-group.create", (body) => ({ group: body.id, apps: ((body.items as { appId: string; deployment: string }[] | undefined) ?? []).map((i) => ({ appId: i.appId, deployment: i.deployment })) })],
  ["POST", /^\/deployment-groups\/([^/]+)\/rollback$/, "deployment-group.rollback", (body) => ({ group: body.id })],
  ["PUT", /^\/ceilings\/([^/]+)$/, "ceiling.put"],
  ["DELETE", /^\/ceilings\/([^/]+)$/, "ceiling.delete"],
  ["PUT", /^\/shared\/((?:kv|blob)\/.+)$/, "shared.put", pick("quota")],
  ["DELETE", /^\/shared\/((?:kv|blob)\/.+)$/, "shared.delete", pick("deleted")],
  ["PUT", /^\/metrics\/alerts$/, "alerts.put"],
  ["DELETE", /^\/metrics\/alerts$/, "alerts.delete"],
  ["PUT", /^\/tenants\/[^/]+$/, "tenant.put", pick("issuer")],
  ["DELETE", /^\/tenants\/[^/]+$/, "tenant.delete"],
  ["POST", /^\/tenants\/[^/]+\/apps\/([^/]+)\/strikes$/, "app.strike"],
  ["PUT", /^\/tenants\/[^/]+\/apps\/([^/]+)\/rate-limit-ceiling$/, "rate-limits.ceiling.put", pick("ceiling")],
  ["DELETE", /^\/tenants\/[^/]+\/apps\/([^/]+)\/rate-limit-ceiling$/, "rate-limits.ceiling.delete"],
];

/** Operator actions on one app: group 1 of their pattern is the app, not a target. */
const OPERATOR_APP_ACTIONS = new Set(["app.strike", "rate-limits.ceiling.put", "rate-limits.ceiling.delete"]);

/** Requests that change nothing, or are not the tenant's administration. */
const NOT_AUDITED = new Set(["/v1/token", "/v1/audit"]);

/** The audit entry a successful admin request makes, or undefined when it makes none (reads, tokens). */
export function auditRoute(method: string, pathname: string): AuditRoute | undefined {
  if (!pathname.startsWith("/v1/") || NOT_AUDITED.has(pathname)) return undefined;
  const app = /^\/v1\/apps\/([^/]+)(\/.*)?$/.exec(pathname);
  if (app) {
    const appId = safeDecode(app[1]!);
    const rest = app[2] ?? "";
    // The files of an import, one request each: data.import and data.import.finish record it.
    if (/^\/import\/(sql|kv|blob)\//.test(rest)) return undefined;
    for (const [verb, pattern, action, detail] of APP_RULES) {
      const m = method === verb ? pattern.exec(rest) : null;
      if (m) return route(action, appId, m[1], detail);
    }
  } else {
    for (const [verb, pattern, action, detail] of RULES) {
      const m = method === verb ? pattern.exec(pathname.slice(3)) : null;
      if (!m) continue;
      const onApp = OPERATOR_APP_ACTIONS.has(action);
      const appId = onApp ? safeDecode(m[1]!) : m[2] !== undefined ? safeDecode(m[2]) : undefined;
      return route(action, appId, onApp ? undefined : m[1], detail);
    }
  }
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return undefined;
  // An endpoint without a rule is still recorded.
  return { ...route("admin." + method.toLowerCase(), app ? safeDecode(app[1]!) : undefined, undefined, undefined), target: pathname };
}

function route(action: string, appId: string | undefined, target: string | undefined, detail: AuditRoute["detail"]): AuditRoute {
  const out: AuditRoute = { action };
  if (appId && isAppId(appId)) out.appId = appId;
  const t = target === undefined ? undefined : safeDecode(target);
  if (t) out.target = t;
  if (detail) out.detail = detail;
  return out;
}

function registry(env: PlatformEnv, tenantId: string): DurableObjectStub<RegistryObject> {
  return objectStub<RegistryObject>(env, "REGISTRY", tenantId);
}

/** Append an entry to a tenant's audit log. Never throws: the change it records already happened. */
export async function recordAudit(env: PlatformEnv, tenantId: string, entry: NewAuditEntry): Promise<void> {
  try {
    await registry(env, tenantId).appendAudit(entry);
  } catch (e) {
    console.error(JSON.stringify({ rootstock: "error", tenantId, message: "could not write an audit entry", action: entry.action, cause: String(e) }));
  }
}

/**
 * After an admin request: if it succeeded and changed something, record who did what. identity
 * resolves the tenant and the credential (auth verified them already); operator paths name the
 * tenant themselves.
 */
export async function auditRequest(
  env: PlatformEnv,
  request: Request,
  url: URL,
  response: Response,
  requestId: string,
  identity: () => Promise<{ tenantId: string; actor: AuditActor }>,
): Promise<void> {
  if (response.status >= 400) return;
  const r = auditRoute(request.method, url.pathname);
  if (!r) return;
  const operator = /^\/v1\/tenants\/([^/]+)/.exec(url.pathname);
  let who: { tenantId: string; actor: AuditActor };
  if (operator) {
    const tenantId = safeDecode(operator[1]!);
    if (!tenantId) return;
    who = { tenantId, actor: { kind: "operator" } };
  } else {
    try {
      who = await identity();
    } catch {
      return;
    }
  }
  const entry: NewAuditEntry = { occurredAt: Date.now(), action: r.action, actor: who.actor, requestId };
  if (r.appId) entry.appId = r.appId;
  if (r.target) entry.target = r.target;
  // The header the deployment trusts for the client's address (ROOTSTOCK_CLIENT_IP_HEADER), not one a client can set.
  const ip = clientIp(request, env);
  if (ip) entry.ip = ip;
  if (r.detail && response.headers.get("content-type")?.includes("json")) {
    const body = (await response.clone().json().catch(() => undefined)) as unknown;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const detail = r.detail(body as Record<string, unknown>);
      if (Object.keys(detail).length) entry.detail = detail;
    }
  }
  await recordAudit(env, who.tenantId, entry);
}

/** GET /v1/audit; undefined for any other path. */
export async function handleAudit(env: PlatformEnv, request: Request, url: URL, tenantId: string): Promise<Response | undefined> {
  if (url.pathname !== "/v1/audit") return undefined;
  if (request.method !== "GET") return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: "GET" } });
  const q = url.searchParams;
  const query: AuditQuery = { limit: int(q, "limit", 1, MAX_AUDIT_PAGE) ?? 100 };
  const after = int(q, "after", 0);
  const before = int(q, "before", 0);
  if (after !== undefined) query.after = after;
  if (before !== undefined) query.before = before;
  const appId = q.get("appId");
  if (appId) query.appId = appId;
  const action = q.get("action");
  if (action) query.action = action;
  const source = q.get("source");
  if (source) {
    if (!SOURCES.includes(source as AuditSource)) throw new RootstockError("E_REQUEST_INVALID", "source must be one of " + SOURCES.join(", "), { source });
    query.source = source as AuditSource;
  }
  return Response.json((await registry(env, tenantId).audit(query)) satisfies AuditPage);
}

function int(q: URLSearchParams, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const raw = q.get(name);
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new RootstockError("E_REQUEST_INVALID", name + " must be an integer from " + min + (max < Number.MAX_SAFE_INTEGER ? " to " + max : ""), { [name]: raw });
  return n;
}
