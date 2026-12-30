import type { PlatformEvent } from "./events.js";
import type { PublicJwk } from "./jose.js";
import type { AppGrant, Permission, TenantAuthPolicy, UserConsent } from "./grant.js";
import type { Provenance, ScopeDeclaration } from "./manifest.js";
import type { PrincipalKind } from "./principal.js";

/*
 * The admin API the host backend calls (base: <gateway>/v1). Authentication: private_key_jwt
 * with the tenant's key, or a static API key in development and single-tenant deployments.
 *
 *   PUT    /v1/apps/{appId}/packages/{digest}           upload a .rootstock (idempotent) → PackageInfo
 *   PUT    /v1/apps/{appId}/packages/catalog:{digest}   take a package of the operator's catalog, no body (idempotent) → PackageInfo
 *   GET    /v1/apps/{appId}/packages/{digest|active}    download a stored package (Rootstock-Package-Digest)
 *   GET    /v1/apps/{appId}/packages/{digest}/auth-requests   AuthRequests of a stored package against the current grant
 *   POST   /v1/apps/{appId}/deployments                 DeployRequest: deploy a digest (and its grant): migrate, then switch
 *   GET    /v1/apps/{appId}/deployments                 DeploymentHistory = Page<Deployment> & { active }, newest first (?limit, ≤ 200)
 *   POST   /v1/apps/{appId}/rollback                    { to, allowSchemaMismatch? }
 *   POST   /v1/apps/{appId}/restore                     { before, expectedActive? }: data and code as they were before a deployment (Cloudflare)
 *   POST   /v1/apps/{draftId}/promote                   the draft's package becomes the next deployment of its app
 *   DELETE /v1/apps/{appId}                             uninstall (data kept for the retention period)
 *   GET    /v1/apps/{appId}/data                        AppDataStatus: installed, scheduled purge, last purge
 *   DELETE /v1/apps/{appId}/data                        purge the app's data now (only while uninstalled) → AppDataPurge
 *   GET    /v1/apps/{appId}/auth-requests               what the active version asks for, and the difference to the grant
 *   GET    /v1/apps/{appId}/describe                    scopes, version, optional API description
 *   GET    /v1/apps/{appId}/suspension                  AppSuspension: whether the circuit breaker suspended the app, and its recent strikes
 *   DELETE /v1/apps/{appId}/suspension                  resume a suspended app and forget its strikes
 *   GET    /v1/apps/{appId}/rate-limits                 AppRateLimits
 *   PUT    /v1/apps/{appId}/rate-limits                 AppRateLimitSettings (replaces the app's own limits; each within the ceiling) → AppRateLimits
 *   DELETE /v1/apps/{appId}/rate-limits                 back to the platform's limits → AppRateLimits
 *   PUT    /v1/apps/{appId}/grant                       If-Match: revision
 *   DELETE /v1/apps/{appId}/grant
 *   PUT    /v1/apps/{appId}/resources                   ResourceDecision[] (replaces all decisions) → Page<ResourceState>
 *   GET    /v1/apps/{appId}/resources                   Page<ResourceState>
 *   GET    /v1/apps/{appId}/secrets                     Page<SecretInfo>
 *   PUT    /v1/apps/{appId}/secrets/{name}              { value }; write only; GET returns metadata
 *   DELETE /v1/apps/{appId}/secrets/{name}
 *   GET    /v1/apps/{appId}/queues                      Page<QueueInfo>
 *   GET    /v1/apps/{appId}/queues/{binding}/dead-letter    DeadLetterPage (?limit, ?cursor)
 *   POST   /v1/apps/{appId}/queues/{binding}/dead-letter/replay   { ids? } → { replayed }
 *   DELETE /v1/apps/{appId}/queues/{binding}/dead-letter   { ids? } → { deleted }
 *   GET    /v1/apps/{appId}/schedules                   Page<ScheduleInfo>
 *   GET    /v1/apps/{appId}/usage                       AppUsage
 *   GET    /v1/apps/{appId}/logs                        LogPage (?limit, ?after, ?before, ?type, ?requestId)
 *   GET    /v1/apps/{appId}/metrics                     MetricsSeries (?from, ?to: epoch ms; ?step: 5m, 1h or 1d)
 *   GET    /v1/apps/{appId}/export                      a ZIP of the app's data
 *   POST   /v1/apps/{appId}/import                      DataExport (rootstock-export.json): purge the app's data, start an import
 *   POST   /v1/apps/{appId}/import/sql/{binding}        sql/<binding>.sql of an export, as the body
 *   POST   /v1/apps/{appId}/import/kv/{binding}         kv/<binding>.jsonl of an export, as the body
 *   PUT    /v1/apps/{appId}/import/blob/{binding}?key=&contentType=&meta=   one object's contents, as the body
 *   POST   /v1/apps/{appId}/import/finish               end the import: deployments may start again
 *   POST   /v1/deployment-groups                        DeploymentGroupRequest → DeploymentGroup: several apps switch together, or none
 *   GET    /v1/deployment-groups                        Page<DeploymentGroup>, newest first (?limit, ≤ 200)
 *   GET    /v1/deployment-groups/{id}                   DeploymentGroup
 *   POST   /v1/deployment-groups/{id}/rollback          DeploymentGroupRollbackRequest → DeploymentGroup: every app back to before the group
 *   GET    /v1/audit                                    AuditPage (?limit, ?after, ?before, ?appId, ?action, ?source)
 *   GET    /v1/shared                                   Page<SharedResourceInfo>: the tenant's shared resources
 *   GET    /v1/shared/{type}/{name}                     SharedResourceInfo
 *   PUT    /v1/shared/{type}/{name}                     SharedResourceUpdate → SharedResourceInfo
 *   DELETE /v1/shared/{type}/{name}                     empty it (?force=true while apps hold grants on it) → { deleted }
 *   PUT    /v1/users/{userId}/consents/{appId}
 *   DELETE /v1/users/{userId}/consents/{appId}
 *   POST   /v1/users/{userId}/revoke                    { before?: epoch ms, apps?: app ids }: the user's tokens and offline consents (of those apps)
 *   POST   /v1/users/{userId}/ceiling-changed           { at?: epoch ms }: offline consents recorded before need renewing
 *   POST   /v1/users/{userId}/purge                     { apps? } → UserPurgeResult: each app deletes the user's data
 *   PUT    /v1/host-scopes                              scopes the host backend offers to apps
 *   PUT    /v1/host-api                                 ApiDescription of the host backend's API (env.RS.host()), for AI prompts and rootstock types
 *   DELETE /v1/host-api
 *   PUT    /v1/policy                                   TenantAuthPolicy
 *   GET    /v1/ceilings                                 Page<NamedCeiling>: the tenant's named ceilings
 *   GET    /v1/ceilings/{name}                          NamedCeiling
 *   PUT    /v1/ceilings/{name}                          NamedCeilingInput → NamedCeiling: assertions refer to it as role:<name>
 *   DELETE /v1/ceilings/{name}
 *   GET    /v1/host-scopes
 *   GET    /v1/host-api                                 ApiDescription, E_NOT_FOUND when the host has put none
 *   GET    /v1/policy
 *   PUT    /v1/metrics/alerts                           UsageAlertsInput → UsageAlerts (with the signing secret when new or rotated)
 *   GET    /v1/metrics/alerts                           UsageAlerts (never the secret)
 *   DELETE /v1/metrics/alerts
 *   GET    /v1/apps/{appId}/grant
 *   GET    /v1/users/{userId}/consents/{appId}
 *   POST   /v1/token                                    token exchange (no admin credentials; the assertion authenticates)
 *   GET    /.well-known/jwks.json                       Rootstock's public keys
 *
 * The operator API registers tenants (Authorization: Bearer <ROOTSTOCK_OPERATOR_KEY>). In
 * self-hosted and development deployments the operator is the host itself.
 *
 *   PUT    /v1/tenants/{tenantId}                       TenantRegistration; creates or replaces (policy fields left out keep their current values)
 *   GET    /v1/tenants/{tenantId}
 *   DELETE /v1/tenants/{tenantId}                       also deletes every app's data and the tenant's shared resources
 *   POST   /v1/tenants/{tenantId}/apps/{appId}/strikes  StrikeRequest → AppSuspension (the watchdog of rootstock serve reports restarts here)
 *   PUT    /v1/tenants/{tenantId}/apps/{appId}/rate-limit-ceiling   AppRateLimitSettings: how far the tenant may raise the app's limits → AppRateLimits
 *   DELETE /v1/tenants/{tenantId}/apps/{appId}/rate-limit-ceiling   back to the platform's ceiling → AppRateLimits
 *   PUT    /v1/catalog/packages/{digest}                upload a .rootstock to the catalog (idempotent) → PackageInfo
 *   GET    /v1/catalog/packages                         Page<PackageInfo>, newest first: the catalog, which every tenant can deploy from
 *   GET    /v1/catalog/packages/{digest}                download a package of the catalog
 *
 * private_key_jwt: Authorization: Bearer <JWT signed with a key of the tenant's JWKS>, claims
 * iss = sub = tenantId, aud = the gateway URL, exp - iat ≤ 300, and a fresh jti.
 */

/**
 * What a list endpoint answers: the items and, when there are more, the cursor for the next page.
 * Lists that are not paged have no cursor; a client that reads it is ready for when they are.
 */
export interface Page<T> {
  items: T[];
  cursor?: string;
}

/** What the operator registers for a tenant: the host's issuer and keys. */
export interface TenantRegistration {
  /** The iss of the host's user assertions; unique across tenants. */
  issuer: string;
  /** Inline keys, or jwksUri; exactly one. */
  jwks?: { keys: PublicJwk[] };
  jwksUri?: string;
  /** Base URL of the host backend's API, for env.RS.host(). */
  hostUrl?: string;
  policy?: Partial<TenantAuthPolicy>;
  /** Where the platform creates the tenant's objects. */
  location?: TenantLocation;
}

/** Cloudflare's location hints for Durable Objects (ignored on workerd). */
export const LOCATION_HINTS = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"] as const;
export type LocationHint = (typeof LOCATION_HINTS)[number];

/**
 * Where a tenant's Durable Objects are created: its registry and auth state, and its apps' databases,
 * KV and blob metadata, queues, state and logs. A hint applies to objects created after it is set;
 * an object stays where it was created.
 */
export interface TenantLocation {
  hint?: LocationHint;
}

/**
 * GET /v1/tenants/{id}/placement (operator): the Cloudflare data center each of a tenant's objects runs in, as its
 * own outbound requests see it. On workerd there is one place: platform "workerd" and nothing else.
 */
export interface TenantPlacement {
  tenantId: string;
  platform: "cloudflare" | "workerd";
  /** The tenant's location hint, as registered. */
  hint?: LocationHint;
  /** Where the gateway that answered runs (request.cf.colo; through a service binding, its own outbound request's colo). */
  gateway?: string;
  registry?: string | null;
  auth?: string | null;
  /** With ?app=: the app's SQL databases, by binding. */
  apps?: Record<string, Record<string, string | null>>;
}

export interface Tenant extends TenantRegistration {
  tenantId: string;
  policy: TenantAuthPolicy;
  /** Epoch milliseconds. */
  createdAt: number;
  updatedAt: number;
}

/** PUT /v1/host-scopes: the scopes the host backend offers to apps, by local name ("profile.read"). */
export type HostScopes = Record<string, ScopeDeclaration>;

/** An API description: an OpenAPI document (3.x, as JSON), or Markdown. */
export type ApiDescription = { format: "openapi"; document: Record<string, unknown> } | { format: "markdown"; text: string };

/** Most bytes PUT /v1/host-api takes (the JSON body). */
export const MAX_HOST_API_BYTES = 512 * 1024;

/**
 * checking: migrated, the smoke check is running. canary: checked, serving a share of the app's
 * requests next to the active deployment until it is promoted or rolled back.
 */
export type DeploymentStatus = "pending" | "migrating" | "checking" | "canary" | "activating" | "active" | "superseded" | "failed";

export interface Deployment {
  id: string;
  appId: string;
  digest: string;
  version: string;
  schemaVersion: number;
  status: DeploymentStatus;
  /** Epoch milliseconds. */
  createdAt: number;
  activatedAt?: number;
  error?: { code: string; message: string; detail?: Record<string, unknown> };
  /** The smoke check before the deployment took traffic; absent for rollbacks, which are not checked. */
  check?: DeploymentCheck;
  /** The canary phase, when the deployment asked for one: settings, counts and how it ended. */
  canary?: CanaryState;
  /** A restore: the deployment whose state from before it this one brought back. */
  restoredBefore?: string;
  /** In the answer to a POST /deployments with `grant`: the revision of the grant it wrote. */
  grantRevision?: number;
  /** The deployment group it belongs to, when it was deployed with others (POST /v1/deployment-groups). */
  group?: string;
}

/** POST /v1/deployment-groups: deploy several apps at once; they all switch together, or none does. */
export interface DeploymentGroupRequest {
  /** One package per app, at most 32 apps, each at most once. */
  items: DeploymentGroupItemRequest[];
}

export interface DeploymentGroupItemRequest {
  appId: string;
  /** As DeployRequest.digest: a stored package, or "catalog:<digest>". */
  digest: string;
  /** Deploy only if the app's active deployment is still this one (null: it has none). */
  expectedActive?: string | null;
  /**
   * The app's grant, decided with the group, as DeployRequest.grant: checked before any migration,
   * written for every app right before the switch (which then waits ROOTSTOCK_AUTH_CACHE_MS), and put
   * back for every app when the group fails after that.
   */
  grant?: AppGrantInput & { ifMatch?: number };
  /** As DeployRequest.requireGrant: the whole group is refused while this app's grant lacks what its package asks for. */
  requireGrant?: boolean;
}

/** POST /v1/deployment-groups/{id}/rollback: every app of an active group back to its deployment from before the group. */
export interface DeploymentGroupRollbackRequest {
  /** Switch even when an app's database is at a newer schema than its earlier package expects. */
  allowSchemaMismatch?: boolean;
}

/**
 * running: migrating and checking its apps; active: every app switched in one transaction;
 * failed: one app's migration, smoke check or switch failed, and no app switched.
 */
export type DeploymentGroupStatus = "running" | "active" | "failed";

export interface DeploymentGroup {
  id: string;
  status: DeploymentGroupStatus;
  /** Epoch milliseconds. */
  createdAt: number;
  activatedAt?: number;
  /** Each app's deployment, in the order of the request. */
  items: { appId: string; digest: string; deployment: string; status: DeploymentStatus; grantRevision?: number }[];
  /** Why it failed, and which app. */
  error?: { code: string; message: string; appId?: string; detail?: Record<string, unknown> };
  /** A rollback: the group it rolled back. */
  rollbackOf?: string;
}

/**
 * The smoke check: the new deployment is loaded and gets the platform event "health".
 * passed: it answered 2xx; none: it has no health check (404); failed: anything else.
 */
export interface DeploymentCheck {
  result: "passed" | "none" | "failed";
  /** The app's status; 0 when it did not answer (exception while loading, timeout). */
  status: number;
  wallMs: number;
  error?: string;
}

/** POST /deployments { canary }: serve a share of requests from the new deployment first. */
export interface CanaryOptions {
  /** Share of the app's HTTP requests (gateway and App → App) for the new deployment, 1-99. Events stay on the active one. */
  percent: number;
  /** Requests to the canary after which it is decided. Default 100. */
  requests?: number;
  /** Highest share of failed requests (5xx) that still promotes, 0-1. Default 0.05. */
  maxErrorRate?: number;
  /** When the canary is decided at the latest, on the requests seen by then. Default 30, at most 1440. */
  durationMinutes?: number;
}

export interface CanaryState extends Required<CanaryOptions> {
  /** Epoch ms when the canary started and by when it is decided. */
  startedAt: number;
  deadlineAt: number;
  /** Requests the canary served, and how many of them failed. */
  served: number;
  failed: number;
  /** How it ended: promoted (by its numbers, its deadline or an admin), failed (its numbers), aborted (an admin, or the app was uninstalled). */
  outcome?: "promoted" | "failed" | "aborted";
  endedAt?: number;
}

/** POST /v1/apps/{appId}/canary: end the running canary now. */
export interface CanaryRequest {
  action: "promote" | "abort";
}

/** GET /v1/apps/{appId}/deployments: the newest first, and which one is active. */
export type DeploymentHistory = Page<Deployment> & {
  /** The active deployment's id, null when the app has none. */
  active: string | null;
};

/** A stored package, as an upload answers and the catalog lists it. */
export interface PackageInfo {
  digest: string;
  /** The manifest's id and version. */
  appId: string;
  version: string;
  /** Bytes of the files, uncompressed. */
  size: number;
  createdAt: number;
  /** The tenant took it from the operator's catalog: its files are the catalog's. */
  catalog?: true;
}

export interface DeployRequest {
  /** A package the tenant stored, or "catalog:<digest>": one of the operator's catalog, taken on the way. */
  digest: string;
  /** Deploy only if the active deployment is still this one. */
  expectedActive?: string | null;
  /** Start as a canary next to the active deployment instead of switching at once. */
  canary?: CanaryOptions;
  /**
   * Write the app's grant as part of the deployment: checked before the migrations (E_REQUEST_INVALID,
   * E_CONFLICT), written right before the switch (or the canary's start), so the new deployment never
   * takes traffic without it; put back as it was when the switch fails. ifMatch: the revision read
   * (omit or 0 when the app has no grant yet), as If-Match of PUT /grant.
   */
  grant?: AppGrantInput & { ifMatch?: number };
  /**
   * Refuse the deployment while the grant (after `grant`, if given) lacks anything the package asks
   * for: E_SCOPE_NOT_GRANTED with detail.missing (AuthRequests.missing), before the migrations and
   * again right before the switch. Nothing is switched.
   */
  requireGrant?: boolean;
}

export interface RollbackRequest {
  to: string;
  allowSchemaMismatch?: boolean;
}

/**
 * POST /v1/apps/{appId}/restore: bring the app's SQL databases and KV namespaces back to the
 * moment before deployment `before` started, and deploy the package that was active then.
 */
export interface RestoreRequest {
  before: string;
  /** Restore only if the active deployment is still this one. */
  expectedActive?: string | null;
}

export interface ResourceDecision {
  binding: string;
  granted: boolean;
  /** Bytes; the host may lower what was asked. */
  quota?: number;
  access?: "r" | "rw";
  reason?: string;
}

/** A resource of the active manifest, with the decision in force and the quota that applies. */
export interface ResourceState {
  binding: string;
  type: "sql" | "kv" | "blob" | "queue";
  /** For shared resources: the name in grants ("infra:<type>:<name>"). */
  shared?: string;
  /** For a SQL binding that reads another app's database: the name in grants ("infra:sql:<app>/<binding>"). */
  readFrom?: string;
  /** For a SQL binding other apps may read: the tables and views the manifest lists. */
  exports?: string[];
  granted: boolean;
  /** Bytes. Absent for queues. */
  quota?: number;
  access?: "r" | "rw";
  reason?: string;
  /** Whether a host decision exists, or this is the default. */
  decided: boolean;
}

export interface SecretInfo {
  name: string;
  set: boolean;
  updatedAt?: number;
  /** A short fingerprint of the value, never the value. */
  fingerprint?: string;
}

export interface QueueInfo {
  binding: string;
  /** Messages waiting or in delivery. */
  backlog: number;
  inFlight: number;
  deadLetter: number;
  /** Age of the oldest message in the backlog, ms; absent when it is empty. */
  oldestAgeMs?: number;
  maxRetries: number;
  deadLetterEnabled: boolean;
  maxBatchSize: number;
  maxWaitMs: number;
  maxConcurrency: number;
  /** The manifest's alert threshold, when it has one. */
  backlogAlert?: number;
  /** The backlog reached backlogAlert and has not fallen below it since. */
  alerting: boolean;
}

/** GET /v1/apps/{appId}/queues/{binding}/dead-letter: oldest first; cursor is absent on the last page. */
export type DeadLetterPage = Page<DeadLetter>;

export interface DeadLetter {
  id: string;
  body: unknown;
  attempts: number;
  /** Epoch milliseconds: when the message was sent, and when it failed for good. */
  sentAt: number;
  failedAt: number;
  error?: string;
}

export interface ScheduleInfo {
  name: string;
  cron: string;
  timezone: string;
  /** Epoch milliseconds; absent when the cron never matches again. */
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: "ok" | "failed" | "skipped";
  running: boolean;
}

export interface AppUsage {
  appId: string;
  resources: Record<
    string,
    {
      type: "sql" | "kv" | "blob" | "queue";
      bytes?: number;
      quota?: number;
      objects?: number;
      reads?: number;
      writes?: number;
      backlog?: number;
      /** Queues: age of the oldest message, ms. */
      oldestAgeMs?: number;
      /** Queues with an alert threshold: the threshold, and whether the backlog is at or over it. */
      backlogAlert?: number;
      alerting?: boolean;
    }
  >;
}

/** GET /v1/shared/{type}/{name}: a shared resource of the tenant (`infra:<type>:<name>` in grants). */
export interface SharedResourceInfo {
  type: "kv" | "blob";
  name: string;
  /** "infra:<type>:<name>" */
  resource: string;
  bytes: number;
  /** Keys (kv) or objects (blob). */
  objects: number;
  /** Bytes, for every app that writes to it. */
  quota: number;
  /** Whether the quota was set (PUT), or is the default. */
  quotaSet: boolean;
  /** The apps whose grants include the resource, with the access granted. */
  grantees: { appId: string; access: "r" | "rw" }[];
}

/** PUT /v1/shared/{type}/{name} */
export interface SharedResourceUpdate {
  /** Bytes; null returns to the default. */
  quota: number | null;
}

/**
 * rootstock-export.json, the description at the start of an export; also the body of
 * POST /v1/apps/{appId}/import, which may name another app than the one exported.
 */
export interface DataExport {
  format: 1;
  tenantId: string;
  appId: string;
  exportedAt: number;
  /** The app's own resources. SQL databases list their applied migrations (absent in exports made before they did). */
  resources: { binding: string; type: "sql" | "kv" | "blob" | "queue"; migrations?: { name: string; sha256: string; appliedAt: number }[] }[];
  /** Secret names; values are never exported. */
  secrets: string[];
}

/** GET /v1/apps/{appId}/data. Times are epoch milliseconds. */
export interface AppDataStatus {
  appId: string;
  /** Whether the app has an active deployment. */
  installed: boolean;
  /** When the data of the uninstalled app will be purged; absent when no purge is scheduled. */
  purgeAt?: number;
  /** When the data was last purged. */
  purgedAt?: number;
  /** A purge is running. */
  purging: boolean;
}

/** DELETE /v1/apps/{appId}/data: what was purged. */
export interface AppDataPurge {
  appId: string;
  purgedAt: number;
  /** Every own resource any deployment of the app declared. */
  resources: { type: "sql" | "kv" | "blob" | "queue"; binding: string }[];
}

/** POST /v1/users/{userId}/purge: the outcome in each app the platform asked. */
export interface UserPurgeResult {
  userId: string;
  apps: {
    appId: string;
    /** purged: the app answered with 2xx; unsupported: it handles no purge-user events; failed: anything else. */
    status: "purged" | "unsupported" | "failed";
    error?: string;
  }[];
}

export interface AuthRequests {
  appId: string;
  version: string;
  manifestHash: string;
  requested: { app: Permission[]; delegate: Permission[]; offline: boolean; egress: string[]; public: string[] };
  /** What the current grant lacks. */
  missing: { app: Permission[]; delegate: Permission[]; offline: boolean; egress: string[]; public: string[] };
  grant?: AppGrant;
}

/** GET /v1/apps/{appId}/describe: what a front end or an AI building one needs to know about the backend. */
export interface AppDescription {
  appId: string;
  version: string;
  /** The active deployment, absent when the app has none. */
  deployment?: { id: string; digest: string; schemaVersion: number };
  scopes: Record<string, ScopeDeclaration>;
  /** Path prefixes served without credentials, as granted. */
  public?: string[];
  /** An API description the package ships (an OpenAPI document, or Markdown), if any. */
  api?: ApiDescription;
  /** The manifest's provenance: where the active package's source is (GET /packages/active/source when it ships it). */
  provenance?: Provenance;
  /** SQL bindings other apps may read (readFrom), with the tables and views each lists as its contract. */
  exports?: Record<string, string[]>;
}

/** What a log entry is about: a request to the app, a platform event, or a line the app logged. */
export type LogEntryType = "request" | "event" | "console" | "exception" | "alert";

export type ConsoleLevel = "debug" | "info" | "log" | "warn" | "error";

interface LogEntryBase {
  /** Increases with every entry of the app; pass it as ?after or ?before. */
  id: string;
  /** Epoch milliseconds. */
  occurredAt: number;
  /** The deployment that ran, when one did. */
  deployment?: string;
  /** The Rootstock-Request-Id of the request (or of the platform event). */
  requestId?: string;
}

/** One request to the app, from the gateway or from another app. Paths never carry the query. */
export interface RequestLogEntry extends LogEntryBase {
  type: "request";
  method: string;
  path: string;
  status: number;
  /** Until the response headers arrived. */
  wallMs: number;
  /** The platform's error code when the platform answered with an error. */
  code?: string;
  principal?: PrincipalKind;
  /** The calling app, for app-to-app requests. */
  callerApp?: string;
}

/** A platform event delivered to the app (health: the smoke check of a new deployment). */
export interface EventLogEntry extends LogEntryBase {
  type: "event";
  event: PlatformEvent["type"];
  /** The app's status; 0 when it did not answer. */
  status: number;
  wallMs: number;
  error?: string;
}

/** A console.* call of the app's worker, or an exception it threw. Secret values are masked. */
export interface ConsoleLogEntry extends LogEntryBase {
  type: "console" | "exception";
  level: ConsoleLevel;
  message: string;
}

/**
 * The platform noticed something about the app: a queue's backlog reached its alert threshold, or the circuit breaker
 * suspended or resumed it.
 */
export interface AlertLogEntry extends LogEntryBase {
  type: "alert";
  /** The binding; "breaker" for the circuit breaker. */
  resource: string;
  message: string;
  backlog?: number;
  threshold?: number;
  /** The circuit breaker's suspension, when it suspended the app. */
  suspension?: Suspension;
}

export type LogEntry = RequestLogEntry | EventLogEntry | ConsoleLogEntry | AlertLogEntry;

/** GET /v1/apps/{appId}/logs: oldest first; cursor is the id of the last item (the next ?after). */
export type LogPage = Page<LogEntry>;

/** Who made an audited change. */
export type AuditActor =
  /** A static admin key (ROOTSTOCK_ADMIN_KEYS). */
  | { kind: "admin-key" }
  /** private_key_jwt with a key of the tenant's JWKS. */
  | { kind: "tenant-key"; kid?: string }
  /** The operator key. */
  | { kind: "operator" }
  /** The platform itself (for example an app suspended for failing). */
  | { kind: "platform" }
  /**
   * An app, with env.RS.audit: the principal it was serving (its kind, and the user and the apps the
   * request came through, if any).
   */
  | { kind: "app"; appId: string; principal: PrincipalKind; userId?: string; chain?: string[] };

/** Where an audit entry comes from: the admin API (an admin key, a tenant key, the operator), the platform, or an app. */
export type AuditSource = "admin" | "platform" | "app";

/** The source of an entry by its actor. */
export function auditSource(actor: AuditActor): AuditSource {
  return actor.kind === "platform" || actor.kind === "app" ? actor.kind : "admin";
}

/**
 * One change to a tenant, written after it succeeded: deployments, grants, secrets (never their
 * values), resources, consents, revocations, exports, tenant registration and so on.
 */
export interface AuditEntry {
  /** Increases with every entry of the tenant; pass it as ?after or ?before. */
  id: string;
  /** Epoch milliseconds. */
  occurredAt: number;
  /** What happened, such as "deployment.create", "secret.put", "grant.delete", "data.export"; an app's own action for source "app". */
  action: string;
  actor: AuditActor;
  /** auditSource(actor). */
  source: AuditSource;
  appId?: string;
  /** What the action was about, besides the app: a secret's name, a user id, a digest, a queue binding. */
  target?: string;
  /** A few facts from the answer: a deployment id and version, a grant revision, a secret's fingerprint. */
  detail?: Record<string, unknown>;
  requestId?: string;
  /** The client's address, when the platform knows it (CF-Connecting-IP on Cloudflare). */
  ip?: string;
}

/**
 * What the platform meters per app: requests to it (from the gateway and from other apps), with
 * 4xx and 5xx answers and wall time to the response headers; platform events; calls of its
 * bindings by type; its outbound fetches and their bytes (request and response bodies).
 */
export const METRICS = [
  "requests",
  "clientErrors",
  "errors",
  "wallMs",
  "events",
  "eventErrors",
  "eventWallMs",
  "sqlCalls",
  "kvCalls",
  "blobCalls",
  "queueCalls",
  "egressRequests",
  "egressBytes",
] as const;

export type MetricName = (typeof METRICS)[number];
export type MetricValues = Record<MetricName, number>;

/** One step of a series: the metrics of the interval that starts at `at` (epoch ms). */
export interface MetricsPoint extends MetricValues {
  at: number;
}

/** GET /v1/apps/{appId}/metrics. Steps without any activity are left out. */
export interface MetricsSeries {
  appId: string;
  from: number;
  to: number;
  stepMs: number;
  points: MetricsPoint[];
  totals: MetricValues;
}

/** A threshold: when an app's metric reaches it within the current UTC hour or day, the webhook is called once for that window. */
export interface UsageAlertRule {
  id: string;
  /** Absent: every app of the tenant, each on its own. */
  appId?: string;
  metric: MetricName;
  window: "1h" | "1d";
  threshold: number;
}

/** PUT /v1/metrics/alerts. */
export interface UsageAlertsInput {
  /** https (http only for localhost); the platform POSTs UsageAlertEvent to it. */
  url: string;
  rules: UsageAlertRule[];
  /** Make a new signing secret (the answer carries it once). */
  rotateSecret?: boolean;
}

export interface UsageAlerts {
  url: string;
  rules: UsageAlertRule[];
  updatedAt: number;
  /** The signing secret, only in the answer to a PUT that created it. Store it: it is never shown again. */
  secret?: string;
}

/** A usage alert: an app's metric reached a rule's threshold in the current window. */
export interface UsageAlertEvent {
  id: string;
  type: "usage.threshold";
  tenantId: string;
  appId: string;
  rule: UsageAlertRule;
  windowStart: number;
  windowEnd: number;
  /** The metric's value in the window when the threshold was reached. */
  value: number;
  occurredAt: number;
}

/** The circuit breaker suspended or resumed an app. Sent whether or not the tenant has usage alert rules. */
export interface BreakerAlertEvent {
  id: string;
  /** app.suspended: the circuit breaker took the app offline (again, after a failed probe); app.resumed: its probes passed. */
  type: "app.suspended" | "app.resumed";
  tenantId: string;
  appId: string;
  deployment: string;
  /** With app.suspended. */
  suspension?: Suspension;
  occurredAt: number;
}

/**
 * The body of a webhook call. Headers: Rootstock-Webhook-Id (the id; the same on retries) and
 * Rootstock-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" with the secret>.
 * Any 2xx answer acknowledges it; otherwise it is retried with backoff for about a day.
 */
export type WebhookEvent = UsageAlertEvent | BreakerAlertEvent;

/** GET /v1/audit: oldest first; cursor is the id of the last item (the next ?after). */
export type AuditPage = Page<AuditEntry>;

/**
 * What counts against an app's circuit breaker: a request or event the platform stopped at its wall
 * clock ("timeout"), a platform limit that stopped the worker ("limit": CPU, memory, subrequests),
 * and a restart of the self-hosted process the watchdog attributed to the app ("restart").
 */
export type StrikeKind = "timeout" | "limit" | "restart";

export interface Strike {
  kind: StrikeKind;
  /** Epoch milliseconds. */
  occurredAt: number;
  /** The deployment that was active. */
  deployment: string;
  requestId?: string;
  cause?: string;
  /** Who made the request: "user:<id>", "app:<id>", "host" or "anonymous". Absent for events and restarts, which are the app's own. */
  caller?: string;
}

/**
 * An app the circuit breaker took offline: answered with E_APP_SUSPENDED until it is redeployed or resumed, or until
 * its probes pass. After a cooldown (retryAt) it is half open: the next invocations, up to the policy's probes, run as
 * probes. A strike in one suspends it again with a longer cooldown; when they all pass it is resumed.
 */
export interface Suspension {
  /** Epoch milliseconds: when it was suspended, or suspended again after a failed probe. */
  suspendedAt: number;
  /** The deployment that was suspended; a new deployment (or a rollback) ends the suspension. */
  deployment: string;
  /**
   * What suspended it: this many strikes of this kind within windowMs (counted with at most the policy's perCaller
   * strikes of each caller), or a probe that failed (probe: true).
   */
  reason: { kind: StrikeKind; strikes: number; windowMs: number; probe?: boolean };
  /** Suspensions in a row: 1 the first time, one more for each failed probe. The cooldown grows with it. */
  level: number;
  /** When probes may start (epoch milliseconds); null when the policy has no automatic recovery. */
  retryAt: number | null;
  /** Probes that passed since the cooldown ended, probes running now, and how many must pass. */
  probes: { passed: number; running: number; needed: number };
}

/** GET /v1/apps/{appId}/suspension. */
export interface AppSuspension {
  appId: string;
  suspended: Suspension | null;
  /** The strikes inside the breaker's windows, oldest first. */
  strikes: Strike[];
}

/** A token bucket: tokens added per second, and its size. */
export interface RateLimit {
  ratePerSecond: number;
  burst: number;
}

/**
 * The rate limits an app's administrator can set: every request to the app (app), its requests
 * without credentials (anonymous), one caller's share (caller: a user, an app or an address) and
 * one address's share on its public paths (anonymousCaller).
 */
export type AppRateLimitName = "app" | "anonymous" | "caller" | "anonymousCaller";

export type AppRateLimitSettings = Partial<Record<AppRateLimitName, RateLimit>>;

/** GET /v1/apps/{appId}/rate-limits. */
export interface AppRateLimits {
  appId: string;
  /** What applies: the app's own limits where it has them, the platform's otherwise. */
  limits: Record<AppRateLimitName, RateLimit>;
  /** The app's own limits (PUT /rate-limits). */
  overrides: AppRateLimitSettings;
  /** The most the app's own limits may be: the operator's for this app, or the platform's. */
  ceiling: Record<AppRateLimitName, RateLimit>;
}

/** POST /v1/tenants/{tenantId}/apps/{appId}/strikes (operator). deployment defaults to the active one. */
export interface StrikeRequest {
  kind: StrikeKind;
  deployment?: string;
  requestId?: string;
  cause?: string;
}

/** PUT /v1/apps/{appId}/grant: the fields the host decides; the rest is Rootstock's. */
export type AppGrantInput = Pick<AppGrant, "app" | "delegate" | "offline"> & Partial<Pick<AppGrant, "basedOnManifest" | "note" | "decidedBy">>;

/** PUT /v1/users/{userId}/consents/{appId}. */
export type UserConsentInput = Pick<UserConsent, "scopes" | "offline"> & Partial<Pick<UserConsent, "expiresAt">>;

export type { AppGrant, UserConsent, TenantAuthPolicy, Permission };
