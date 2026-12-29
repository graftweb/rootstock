import { CATALOG_PREFIX, PACKAGE_MEDIA_TYPE } from "@graftweb/rootstock-protocol";
import type {
  AppDataPurge,
  AppDataStatus,
  ApiDescription,
  AppDescription,
  DataExport,
  DeploymentGroup,
  DeploymentGroupRequest,
  DeploymentGroupRollbackRequest,
  AppGrant,
  AppGrantInput,
  AppRateLimits,
  AppRateLimitSettings,
  AppSuspension,
  AppUsage,
  AuditPage,
  AuditSource,
  AuthRequests,
  DeadLetterPage,
  CanaryRequest,
  Deployment,
  DeploymentHistory,
  DeployRequest,
  HostScopes,
  LogEntryType,
  LogPage,
  MetricsSeries,
  QueueInfo,
  ResourceDecision,
  Page,
  PackageInfo,
  ResourceState,
  RestoreRequest,
  StrikeRequest,
  RollbackRequest,
  ScheduleInfo,
  SecretInfo,
  SharedResourceInfo,
  Tenant,
  TenantPlacement,
  NamedCeiling,
  TenantAuthPolicy,
  TenantRegistration,
  UserConsent,
  UsageAlerts,
  UsageAlertsInput,
  UserConsentInput,
  UserPurgeResult,
} from "@graftweb/rootstock-protocol";
import { signAdminJwt } from "./assertion.js";
import { errorFrom, seg, trimUrl } from "./http.js";
import type { SigningKey } from "./keys.js";

/** GET /v1/apps/{appId}/logs parameters. */
export type LogQuery = {
  /** At most this many entries (1–1000, default 100). */
  limit?: number;
  /** Entries after this id (a page's cursor): the next ones, for following the log. */
  after?: string;
  /** Entries before this id: the page before. */
  before?: string;
  type?: LogEntryType;
  requestId?: string;
};

/** GET /v1/audit parameters. */
export type AuditQuery = {
  /** At most this many entries (1–1000, default 100). */
  limit?: number;
  /** Entries after this id (a page's cursor). */
  after?: string;
  /** Entries before this id: the page before. */
  before?: string;
  appId?: string;
  /** Only this action, such as "secret.put". */
  action?: string;
  /** Only the entries of the admin API, of the platform, or those apps wrote (env.RS.audit). */
  source?: AuditSource;
};

/** How the admin client authenticates: private_key_jwt with the tenant's signing key, or a static admin key. */
export type Credentials = { key: SigningKey; apiKey?: undefined } | { apiKey: string; key?: undefined };

export type AdminClientOptions = Credentials & {
  /** The gateway URL. */
  url: string;
  tenantId: string;
  fetch?: typeof fetch;
};

interface Call {
  method: string;
  path: string;
  json?: unknown;
  body?: BodyInit;
  type?: string;
  headers?: Record<string, string>;
}

function caller(url: string, auth: () => Promise<string>, fetcher: typeof fetch) {
  return async function call(c: Call): Promise<Response> {
    const headers = new Headers(c.headers);
    headers.set("authorization", "Bearer " + (await auth()));
    let body = c.body;
    if (c.json !== undefined) {
      body = JSON.stringify(c.json);
      headers.set("content-type", "application/json");
    } else if (c.type) headers.set("content-type", c.type);
    // A streamed body needs duplex "half" in Node's fetch; other runtimes ignore it.
    const stream = typeof ReadableStream !== "undefined" && body instanceof ReadableStream ? { duplex: "half" } : {};
    const res = await fetcher(url + c.path, { method: c.method, headers, ...(body !== undefined ? { body } : {}), ...stream } as RequestInit);
    if (!res.ok) throw await errorFrom(res);
    return res;
  };
}

async function json<T>(p: Promise<Response>): Promise<T> {
  return (await (await p).json()) as T;
}

async function none(p: Promise<Response>): Promise<void> {
  await (await p).body?.cancel();
}

function query(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s ? "?" + s : "";
}

/** The tenant's admin API, authenticated with private_key_jwt (a fresh JWT per call) or a static key. */
export function createAdminClient(options: AdminClientOptions) {
  const url = trimUrl(options.url);
  const auth = options.key ? () => signAdminJwt(options.key, { tenantId: options.tenantId, url }) : async () => options.apiKey!;
  const call = caller(url, auth, options.fetch ?? fetch);
  const app = (id: string) => "/v1/apps/" + seg(id);
  return {
    // packages and deployments
    /** A stored package as .rootstock bytes, by digest or "active" (the active deployment's), with its digest. */
    async getPackage(appId: string, digest: string | "active"): Promise<{ digest: string; zip: Uint8Array }> {
      const res = await call({ method: "GET", path: app(appId) + "/packages/" + seg(digest) });
      return { digest: res.headers.get("rootstock-package-digest") ?? digest, zip: new Uint8Array(await res.arrayBuffer()) };
    },
    /**
     * The files under source/ of a stored package, by digest or "active", as a ZIP of paths relative to source/,
     * with the package's digest and the source's (sourceDigest). E_NOT_FOUND when the package has no source.
     */
    async getPackageSource(appId: string, digest: string | "active"): Promise<{ digest: string; sourceDigest: string; zip: Uint8Array }> {
      const res = await call({ method: "GET", path: app(appId) + "/packages/" + seg(digest) + "/source" });
      return { digest: res.headers.get("rootstock-package-digest") ?? digest, sourceDigest: res.headers.get("rootstock-source-digest") ?? "", zip: new Uint8Array(await res.arrayBuffer()) };
    },
    putPackage: (appId: string, digest: string, zip: BodyInit) => none(call({ method: "PUT", path: app(appId) + "/packages/" + seg(digest), body: zip, type: PACKAGE_MEDIA_TYPE })),
    /** Take a package of the operator's catalog for the app, without uploading it; deploy it by its digest then. */
    takeCatalogPackage: (appId: string, digest: string) => json<PackageInfo>(call({ method: "PUT", path: app(appId) + "/packages/" + seg(CATALOG_PREFIX + digest) })),
    deploy: (appId: string, request: DeployRequest) => json<Deployment>(call({ method: "POST", path: app(appId) + "/deployments", json: request })),
    listDeployments: (appId: string, options: { limit?: number } = {}) => json<DeploymentHistory>(call({ method: "GET", path: app(appId) + "/deployments" + query(options) })),
    /** Deploy several apps together: they all switch in one transaction, or none does. */
    deployGroup: (request: DeploymentGroupRequest) => json<DeploymentGroup>(call({ method: "POST", path: "/v1/deployment-groups", json: request })),
    getDeploymentGroup: (id: string) => json<DeploymentGroup>(call({ method: "GET", path: "/v1/deployment-groups/" + seg(id) })),
    listDeploymentGroups: (options: { limit?: number } = {}) => json<Page<DeploymentGroup>>(call({ method: "GET", path: "/v1/deployment-groups" + query(options) })),
    /** Every app of an active group back to its deployment from before the group, together. */
    rollbackDeploymentGroup: (id: string, request: DeploymentGroupRollbackRequest = {}) => json<DeploymentGroup>(call({ method: "POST", path: "/v1/deployment-groups/" + seg(id) + "/rollback", json: request })),
    rollback: (appId: string, request: RollbackRequest) => json<Deployment>(call({ method: "POST", path: app(appId) + "/rollback", json: request })),
    /** Bring SQL and KV back to before a deployment and redeploy the code active then (Cloudflare; E_UNSUPPORTED on workerd). */
    restore: (appId: string, request: RestoreRequest) => json<Deployment>(call({ method: "POST", path: app(appId) + "/restore", json: request })),
    promote: (draftId: string) => json<Deployment>(call({ method: "POST", path: app(draftId) + "/promote" })),
    /** End the running canary now: promote it (it becomes the active deployment) or abort it. */
    endCanary: (appId: string, action: CanaryRequest["action"]) => json<Deployment>(call({ method: "POST", path: app(appId) + "/canary", json: { action } satisfies CanaryRequest })),
    /** Uninstall; the data is purged when the retention period ends. */
    uninstall: (appId: string) => none(call({ method: "DELETE", path: app(appId) })),
    getDataStatus: (appId: string) => json<AppDataStatus>(call({ method: "GET", path: app(appId) + "/data" })),
    /** Purge the data of an uninstalled app now. */
    purgeData: (appId: string) => json<AppDataPurge>(call({ method: "DELETE", path: app(appId) + "/data" })),
    describe: (appId: string) => json<AppDescription>(call({ method: "GET", path: app(appId) + "/describe" })),
    /** Whether the circuit breaker took the app offline, and its recent strikes. */
    getSuspension: (appId: string) => json<AppSuspension>(call({ method: "GET", path: app(appId) + "/suspension" })),
    /** Bring a suspended app back online (and forget its strikes) without redeploying it. */
    deleteSuspension: (appId: string) => none(call({ method: "DELETE", path: app(appId) + "/suspension" })),
    /** The app's rate limits: what applies, its own, and how far they may go. */
    getRateLimits: (appId: string) => json<AppRateLimits>(call({ method: "GET", path: app(appId) + "/rate-limits" })),
    /** Replace the app's own rate limits (each within the ceiling; E_REQUEST_INVALID otherwise). */
    putRateLimits: (appId: string, settings: AppRateLimitSettings) => json<AppRateLimits>(call({ method: "PUT", path: app(appId) + "/rate-limits", json: settings })),
    /** Back to the platform's limits. */
    deleteRateLimits: (appId: string) => json<AppRateLimits>(call({ method: "DELETE", path: app(appId) + "/rate-limits" })),
    // authorization
    getAuthRequests: (appId: string) => json<AuthRequests>(call({ method: "GET", path: app(appId) + "/auth-requests" })),
    /** What a stored package asks for, against the current grant: decide before deploying it (deploy's grant or requireGrant). */
    getPackageAuthRequests: (appId: string, digest: string) => json<AuthRequests>(call({ method: "GET", path: app(appId) + "/packages/" + seg(digest) + "/auth-requests" })),
    /** The grant, or undefined when there is none. */
    async getGrant(appId: string): Promise<AppGrant | undefined> {
      try {
        return await json<AppGrant>(call({ method: "GET", path: app(appId) + "/grant" }));
      } catch (e) {
        if ((e as { code?: string }).code === "E_NOT_FOUND") return undefined;
        throw e;
      }
    },
    /** Write the grant. ifMatch: the revision read (omit when creating); E_CONFLICT when it changed. */
    putGrant: (appId: string, grant: AppGrantInput, options: { ifMatch?: number } = {}) =>
      json<AppGrant>(call({ method: "PUT", path: app(appId) + "/grant", json: grant, ...(options.ifMatch !== undefined ? { headers: { "if-match": `"${options.ifMatch}"` } } : {}) })),
    deleteGrant: (appId: string) => none(call({ method: "DELETE", path: app(appId) + "/grant" })),
    putConsent: (userId: string, appId: string, consent: UserConsentInput) => json<UserConsent>(call({ method: "PUT", path: "/v1/users/" + seg(userId) + "/consents/" + seg(appId), json: consent })),
    getConsent: (userId: string, appId: string) => json<UserConsent>(call({ method: "GET", path: "/v1/users/" + seg(userId) + "/consents/" + seg(appId) })),
    deleteConsent: (userId: string, appId: string) => none(call({ method: "DELETE", path: "/v1/users/" + seg(userId) + "/consents/" + seg(appId) })),
    /**
     * Void the user's tokens (and offline consents) from before `before` (default now): all of them, or only
     * those through or for `apps` (and those apps' offline consents).
     */
    revokeUser: (userId: string, before?: number, apps?: string[]) =>
      json<{ userId: string; before: number; apps?: string[] }>(
        call({ method: "POST", path: "/v1/users/" + seg(userId) + "/revoke", json: { ...(before !== undefined ? { before } : {}), ...(apps ? { apps } : {}) } }),
      ),
    /**
     * Tell Rootstock that the user's ceiling (a role, a department) changed at `at` (default now): offline consents
     * recorded before it stop working (E_CONSENT_REQUIRED) until the host records them again.
     */
    markCeilingChanged: (userId: string, at?: number) => json<{ userId: string; at: number }>(call({ method: "POST", path: "/v1/users/" + seg(userId) + "/ceiling-changed", json: at !== undefined ? { at } : {} })),
    /** Ask each installed app (or the given ones) to delete the user's data. */
    purgeUser: (userId: string, apps?: string[]) => json<UserPurgeResult>(call({ method: "POST", path: "/v1/users/" + seg(userId) + "/purge", json: apps ? { apps } : {} })),
    getHostScopes: () => json<HostScopes>(call({ method: "GET", path: "/v1/host-scopes" })),
    putHostScopes: (scopes: HostScopes) => json<HostScopes>(call({ method: "PUT", path: "/v1/host-scopes", json: scopes })),
    /** The host backend's API as apps call it with env.RS.host(); E_NOT_FOUND when none was put. */
    getHostApi: () => json<ApiDescription>(call({ method: "GET", path: "/v1/host-api" })),
    /** Describe the host backend's API: describeForAI and rootstock types read it. */
    putHostApi: (api: ApiDescription) => json<ApiDescription>(call({ method: "PUT", path: "/v1/host-api", json: api })),
    deleteHostApi: () => none(call({ method: "DELETE", path: "/v1/host-api" })),
    getPolicy: () => json<TenantAuthPolicy>(call({ method: "GET", path: "/v1/policy" })),
    putPolicy: (policy: Partial<TenantAuthPolicy>) => json<TenantAuthPolicy>(call({ method: "PUT", path: "/v1/policy", json: policy })),
    // named ceilings: assertions refer to them as role:<name>
    listCeilings: () => json<Page<NamedCeiling>>(call({ method: "GET", path: "/v1/ceilings" })),
    getCeiling: (name: string) => json<NamedCeiling>(call({ method: "GET", path: "/v1/ceilings/" + seg(name) })),
    /** Define or replace a named ceiling: full permission names, space separated. */
    putCeiling: (name: string, scope: string) => json<NamedCeiling>(call({ method: "PUT", path: "/v1/ceilings/" + seg(name), json: { scope } })),
    deleteCeiling: (name: string) => none(call({ method: "DELETE", path: "/v1/ceilings/" + seg(name) })),
    // resources and secrets
    listResources: (appId: string) => json<Page<ResourceState>>(call({ method: "GET", path: app(appId) + "/resources" })),
    putResources: (appId: string, decisions: ResourceDecision[]) => json<Page<ResourceState>>(call({ method: "PUT", path: app(appId) + "/resources", json: decisions })),
    listSecrets: (appId: string) => json<Page<SecretInfo>>(call({ method: "GET", path: app(appId) + "/secrets" })),
    getSecret: (appId: string, name: string) => json<SecretInfo>(call({ method: "GET", path: app(appId) + "/secrets/" + seg(name) })),
    putSecret: (appId: string, name: string, value: string) => json<SecretInfo>(call({ method: "PUT", path: app(appId) + "/secrets/" + seg(name), json: { value } })),
    deleteSecret: (appId: string, name: string) => none(call({ method: "DELETE", path: app(appId) + "/secrets/" + seg(name) })),
    // shared resources of the tenant (infra:<type>:<name> in grants)
    listSharedResources: () => json<Page<SharedResourceInfo>>(call({ method: "GET", path: "/v1/shared" })),
    getSharedResource: (type: "kv" | "blob", name: string) => json<SharedResourceInfo>(call({ method: "GET", path: "/v1/shared/" + type + "/" + seg(name) })),
    /** Set the resource's quota in bytes, for every app that writes to it; null returns to the default. */
    putSharedResource: (type: "kv" | "blob", name: string, update: { quota: number | null }) =>
      json<SharedResourceInfo>(call({ method: "PUT", path: "/v1/shared/" + type + "/" + seg(name), json: update })),
    /** Delete everything in it. Refused (E_CONFLICT) while apps hold grants on it, unless force. */
    deleteSharedResource: (type: "kv" | "blob", name: string, options: { force?: boolean } = {}) =>
      json<{ deleted: number }>(call({ method: "DELETE", path: "/v1/shared/" + type + "/" + seg(name) + (options.force ? "?force=true" : "") })),
    // queues, schedules, operations
    listQueues: (appId: string) => json<Page<QueueInfo>>(call({ method: "GET", path: app(appId) + "/queues" })),
    /** A page of the queue's dead letters, oldest first; cursor is absent on the last page. */
    listDeadLetters: (appId: string, binding: string, options: { limit?: number; cursor?: string } = {}) =>
      json<DeadLetterPage>(call({ method: "GET", path: app(appId) + "/queues/" + seg(binding) + "/dead-letter" + query(options) })),
    replayDeadLetters: (appId: string, binding: string, ids?: string[]) =>
      json<{ replayed: number }>(call({ method: "POST", path: app(appId) + "/queues/" + seg(binding) + "/dead-letter/replay", json: ids ? { ids } : {} })),
    deleteDeadLetters: (appId: string, binding: string, ids?: string[]) =>
      json<{ deleted: number }>(call({ method: "DELETE", path: app(appId) + "/queues/" + seg(binding) + "/dead-letter", json: ids ? { ids } : {} })),
    listSchedules: (appId: string) => json<Page<ScheduleInfo>>(call({ method: "GET", path: app(appId) + "/schedules" })),
    getUsage: (appId: string) => json<AppUsage>(call({ method: "GET", path: app(appId) + "/usage" })),
    /** The app's log, oldest first: the newest entries, or those after (or before) an entry id. */
    listLogs: (appId: string, params: LogQuery = {}) => json<LogPage>(call({ method: "GET", path: app(appId) + "/logs" + query(params) })),
    /** The app's metrics from `from` to `to` (epoch ms; default the last day) per `step` ("5m", "1h", "1d"; default "1h"). */
    getMetrics: (appId: string, params: { from?: number; to?: number; step?: string } = {}) => json<MetricsSeries>(call({ method: "GET", path: app(appId) + "/metrics" + query(params) })),
    /** The tenant's usage alerts, or undefined when there are none. */
    async getUsageAlerts(): Promise<UsageAlerts | undefined> {
      try {
        return await json<UsageAlerts>(call({ method: "GET", path: "/v1/metrics/alerts" }));
      } catch (e) {
        if ((e as { code?: string }).code === "E_NOT_FOUND") return undefined;
        throw e;
      }
    },
    /** Set the webhook and rules; the answer has the signing secret when it is new (first time, or rotateSecret). */
    putUsageAlerts: (input: UsageAlertsInput) => json<UsageAlerts>(call({ method: "PUT", path: "/v1/metrics/alerts", json: input })),
    deleteUsageAlerts: () => none(call({ method: "DELETE", path: "/v1/metrics/alerts" })),
    /** The tenant's audit log, oldest first: the newest entries, or those after (or before) an entry id. */
    listAudit: (params: AuditQuery = {}) => json<AuditPage>(call({ method: "GET", path: "/v1/audit" + query(params) })),
    /** A ZIP of the app's data, as a response to stream. */
    export: (appId: string) => call({ method: "GET", path: app(appId) + "/export" }),
    // import: begin with the export's rootstock-export.json, send its files, finish (the CLI's rootstock import does all of it)
    /** Purge the app's data (it must be uninstalled) and start importing an export into it. */
    importBegin: (appId: string, description: DataExport) => json<{ appId: string; resources: { type: string; binding: string }[] }>(call({ method: "POST", path: app(appId) + "/import", json: description })),
    /** sql/<binding>.sql of the export, or a part of it that ends with a whole statement. */
    importSql: (appId: string, binding: string, body: BodyInit) => json<{ statements: number }>(call({ method: "POST", path: app(appId) + "/import/sql/" + seg(binding), body, type: "application/sql" })),
    /** kv/<binding>.jsonl of the export, or whole lines of it. */
    importKv: (appId: string, binding: string, body: BodyInit) => json<{ entries: number }>(call({ method: "POST", path: app(appId) + "/import/kv/" + seg(binding), body, type: "application/x-ndjson" })),
    /** One object: its contents and the fields of its line in blob/<binding>/index.jsonl. */
    importBlob: (appId: string, binding: string, key: string, body: BodyInit, options: { size?: number; contentType?: string; meta?: Record<string, string> } = {}) =>
      json<{ key: string; size: number }>(
        call({
          method: "PUT",
          path: app(appId) + "/import/blob/" + seg(binding) + query({ key, size: options.size, contentType: options.contentType, meta: options.meta ? JSON.stringify(options.meta) : undefined }),
          body,
          type: "application/octet-stream",
        }),
      ),
    /** End the import: the app can be deployed again. */
    importFinish: (appId: string) => json<{ appId: string; finished: boolean }>(call({ method: "POST", path: app(appId) + "/import/finish" })),
  };
}

export type AdminClient = ReturnType<typeof createAdminClient>;

/** The operator API: register tenants. */
export function createOperatorClient(options: { url: string; operatorKey: string; fetch?: typeof fetch }) {
  const call = caller(trimUrl(options.url), async () => options.operatorKey, options.fetch ?? fetch);
  const path = (id: string) => "/v1/tenants/" + seg(id);
  return {
    putTenant: (tenantId: string, registration: TenantRegistration) => json<Tenant>(call({ method: "PUT", path: path(tenantId), json: registration })),
    getTenant: (tenantId: string) => json<Tenant>(call({ method: "GET", path: path(tenantId) })),
    deleteTenant: (tenantId: string) => none(call({ method: "DELETE", path: path(tenantId) })),
    /** Where the tenant's objects run on Cloudflare (with apps: their SQL databases too); for diagnosis. */
    getPlacement: (tenantId: string, apps: string[] = []) =>
      json<TenantPlacement>(call({ method: "GET", path: path(tenantId) + "/placement" + (apps.length ? "?" + apps.map((a) => "app=" + encodeURIComponent(a)).join("&") : "") })),
    /** Count a strike against an app's circuit breaker (the watchdog of rootstock serve reports restarts this way). */
    strike: (tenantId: string, appId: string, request: StrikeRequest) => json<AppSuspension>(call({ method: "POST", path: path(tenantId) + "/apps/" + seg(appId) + "/strikes", json: request })),
    /** How far the tenant may raise an app's rate limits, above the platform's ceiling or below it. */
    putRateLimitCeiling: (tenantId: string, appId: string, ceiling: AppRateLimitSettings) =>
      json<AppRateLimits>(call({ method: "PUT", path: path(tenantId) + "/apps/" + seg(appId) + "/rate-limit-ceiling", json: ceiling })),
    /** Back to the platform's ceiling (ROOTSTOCK_RATE_LIMITS). */
    deleteRateLimitCeiling: (tenantId: string, appId: string) => json<AppRateLimits>(call({ method: "DELETE", path: path(tenantId) + "/apps/" + seg(appId) + "/rate-limit-ceiling" })),
    /** Put a package in the catalog: every tenant can then deploy it as "catalog:<digest>" without uploading it. */
    putCatalogPackage: (digest: string, zip: BodyInit) => json<PackageInfo>(call({ method: "PUT", path: "/v1/catalog/packages/" + seg(digest), body: zip, type: PACKAGE_MEDIA_TYPE })),
    listCatalogPackages: () => json<Page<PackageInfo>>(call({ method: "GET", path: "/v1/catalog/packages" })),
    /** A package of the catalog as .rootstock bytes. */
    async getCatalogPackage(digest: string): Promise<Uint8Array> {
      return new Uint8Array(await (await call({ method: "GET", path: "/v1/catalog/packages/" + seg(digest) })).arrayBuffer());
    },
  };
}

export type OperatorClient = ReturnType<typeof createOperatorClient>;
