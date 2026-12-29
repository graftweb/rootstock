/*
 * Contracts between the server's modules. Each directory implements its part; the gateway
 * composes them. Change a contract here, in its own commit, before relying on the change.
 */
import type { AppGrant, AppGrantInput, AuditActor, AuthRequests, Deployment, DeploymentCheck, Permission, PlatformEvent, PlatformEventOutcome, Principal, RootstockManifest, StrikeKind, Suspension, TenantLocation } from "@graftweb/rootstock-protocol";
import type { PlatformEnv, WorkerCode } from "./env.js";
import type { StoredAppRateLimits } from "./ratelimit.js";

export interface Target {
  tenantId: string;
  appId: string;
  /** The path after /<tenant>/<appId>, starting with "/". */
  path: string;
}

/** src/auth */
export interface Auth {
  /** An inbound request to an app: verify the token (or match a public path) and compute the effective principal. */
  authenticate(request: Request, target: Target, manifest: RootstockManifest): Promise<Principal>;
  /** An operator API request: throws E_UNAUTHENTICATED unless it carries ROOTSTOCK_OPERATOR_KEY. */
  operator(request: Request): void;
  /**
   * An admin API request: verify private_key_jwt or an admin key. Resolves to the tenant it acts
   * for and the credential used. Verified once per Request: calling it again returns the same.
   */
  admin(request: Request): Promise<AdminIdentity>;
  /** A call from inside an app worker to another app: compute the principal the target sees. */
  delegate(from: Principal, caller: { tenantId: string; appId: string }, target: { appId: string; manifest: RootstockManifest }, options: { as?: "app"; userId?: string }): Promise<Principal>;
  /** A call from inside an app worker to the host backend: a short-lived token with aud "host", and the tenant's host URL. */
  hostToken(from: Principal, caller: { tenantId: string; appId: string }, options: { as?: "app"; userId?: string }): Promise<{ token: string; url: string }>;
  /** The current AppGrant.app of an app, [] without a grant (shared infra resources check it). */
  appPermissions(tenantId: string, appId: string): Promise<Permission[]>;
  /** Every grant's app permissions on shared infra resources (infra:<type>:<name>), by app (shared resource management). */
  infraGrants(tenantId: string): Promise<InfraGrant[]>;
  /** The principal for platform events (cron, queue): kind "app". */
  appPrincipal(tenantId: string, appId: string, requestId: string): Principal;
  /** Every tenant of the deployment: registered with the operator API or named in ROOTSTOCK_ADMIN_KEYS. */
  tenantIds(): Promise<string[]>;
  /** Whether the tenant exists (registered, or named in ROOTSTOCK_ADMIN_KEYS): from the isolate's cache, at most its window old. */
  hasTenant(tenantId: string): Promise<boolean>;
  /** Handle /v1/token, /.well-known/jwks.json and the auth part of the admin API; undefined when the path is not auth's. */
  handle(request: Request, url: URL): Promise<Response | undefined>;
  /** Grants decided with a deployment (POST /deployments with grant or requireGrant). */
  grants: DeployGrants;
}

/** What control needs of an app's grant when a deployment decides it. */
export interface DeployGrants {
  /** How long other isolates may go on reading a grant from before a write (ROOTSTOCK_AUTH_CACHE_MS). */
  propagationMs: number;
  get(tenantId: string, appId: string): Promise<AppGrant | undefined>;
  /** A grant body checked as PUT /grant checks it: throws E_REQUEST_INVALID. */
  parse(body: unknown): AppGrantInput;
  /** Write it when the grant's revision is still ifMatch (0 or undefined: no grant yet); E_CONFLICT otherwise. */
  put(tenantId: string, appId: string, grant: AppGrantInput, ifMatch: number | undefined): Promise<AppGrant>;
  /** Put a grant back as it was before a write (undefined: there was none), if nobody changed it since. Never throws. */
  restore(tenantId: string, appId: string, previous: AppGrant | undefined, written: AppGrant): Promise<void>;
  /** What a manifest asks for and what the grant lacks. */
  requests(manifest: RootstockManifest, grant: AppGrant | undefined): Promise<AuthRequests>;
}

export interface InfraGrant {
  appId: string;
  /** "infra:<type>:<name>" */
  resource: string;
  access: string[];
}

export interface AdminIdentity {
  tenantId: string;
  actor: Extract<AuditActor, { kind: "admin-key" | "tenant-key" }>;
}

/** What auth needs from the other modules. src/auth exports createAuth(env: PlatformEnv, deps?: AuthDeps): Auth. */
export interface AuthDeps {
  /** The manifest of an app's active deployment (token exchange and auth-requests need it). */
  manifest?(tenantId: string, appId: string): Promise<RootstockManifest | undefined>;
  /** After DELETE /v1/tenants/{id}: delete the tenant's apps and data. */
  tenantDeleted?(tenantId: string): Promise<void>;
  /** After PUT /v1/tenants/{id}: where the tenant's objects are created from now on. */
  tenantPlaced?(tenantId: string, location: TenantLocation | undefined): Promise<void>;
  /** The manifest of a stored package of the app (or of one of its drafts); undefined when there is none. */
  packageManifest?(tenantId: string, appId: string, digest: string): Promise<RootstockManifest | undefined>;
}

/** src/control */
export interface Control {
  /**
   * The active deployment of an app and what the loader needs to run it. The pointer is cached in
   * the isolate for about a second (the switch window); package content is cached by digest.
   * split: an HTTP request, which a running canary gets its share of (ActiveApp.canary).
   */
  active(tenantId: string, appId: string, options?: { split?: boolean }): Promise<ActiveApp | undefined>;
  /**
   * Count one request a canary served (failed: a 5xx, or no answer). Its numbers may end it:
   * promoted (the pointer switches) or failed. Never throws.
   */
  canaryOutcome(tenantId: string, appId: string, deployment: string, failed: boolean): Promise<void>;
  /**
   * The circuit breaker: count a timeout, a limit error or an attributed restart against the
   * deployment that was active (caller: who made the request, for the per-caller cap). Enough of
   * them within the policy's window suspend the app; a strike in a probe suspends it again. Never
   * throws: a strike that cannot be recorded is dropped.
   */
  strike(tenantId: string, appId: string, strike: { kind: StrikeKind; deployment: string; requestId?: string; cause?: string; caller?: string }): Promise<void>;
  /**
   * May an invocation of a suspended app run now, as a probe? Yes after its cooldown, for up to the
   * policy's probes; the place is held until probeDone or leaseMs.
   */
  probe(tenantId: string, appId: string, deployment: string, requestId: string, leaseMs: number): Promise<{ allowed: boolean; probe?: boolean; suspension?: Suspension }>;
  /** A probe ended; passed: without a strike. Enough passed probes resume the app. Never throws. */
  probeDone(tenantId: string, appId: string, requestId: string, passed: boolean): Promise<void>;
  /** Handle the deployment part of the admin API; undefined when the path is not control's. */
  handle(request: Request, url: URL, tenantId: string): Promise<Response | undefined>;
  /** The manifest of a stored package of the app (or of one of its drafts); undefined when there is none. */
  packageManifest(tenantId: string, appId: string, digest: string): Promise<RootstockManifest | undefined>;
}

/** What control needs from the other modules. src/control exports createControl(env: PlatformEnv, deps: ControlDeps): Control. */
export interface ControlDeps {
  infra: Infra;
  /**
   * The smoke check of a deployment that is not active yet: load it and deliver the health event
   * (the runtime). Without it deployments are not checked (result "none").
   */
  check?(tenantId: string, app: ActiveApp): Promise<DeploymentCheck>;
  /** Grants decided with a deployment; without it, POST /deployments refuses grant and requireGrant. */
  grants?: DeployGrants;
}

export interface ActiveApp {
  deployment: Deployment;
  manifest: RootstockManifest;
  /** Loader modules by package path (JavaScript as text, JSON and WebAssembly as typed objects), without env and globalOutbound (the runtime adds them). */
  modules: WorkerCode["modules"];
  mainModule: string;
  /** Set while the circuit breaker holds the app offline: the runtime refuses to run it (E_APP_SUSPENDED). */
  suspended?: Suspension;
  /** The deployment is a running canary, not the active one: report each request's outcome with canaryOutcome. */
  canary?: true;
  /** The app's own rate limits and their ceiling (PUT /v1/apps/{appId}/rate-limits), when it has any. */
  rateLimits?: StoredAppRateLimits;
}

/** src/infra. It exports createInfra(env: PlatformEnv, deps?: InfraDeps): Infra. */
export interface Infra {
  /**
   * The env an app worker gets for a deployment: one entry per granted resource, secret and var.
   * Resources are stubs bound with props that fix tenant, app and binding; env.__rootstock_bindings
   * maps each to its kind and env.__rootstock_resources holds the host's decisions (env.RS.resources).
   * Throws E_SECRET_MISSING when a required secret is not set.
   */
  appEnv(tenantId: string, appId: string, manifest: RootstockManifest, ctx: { exports: Record<string, unknown> }): Promise<Record<string, unknown>>;
  /**
   * Changes whenever what appEnv returns would change (secrets, vars, decisions, activation).
   * The runtime puts it in the loader name with the deployment id. Cached for a few seconds per isolate.
   */
  envRevision(tenantId: string, appId: string): Promise<string>;
  /**
   * Before a deployment begins (control calls it before migrating): refuse a manifest whose infra
   * parts are invalid or over the limits (E_MANIFEST_INVALID) or whose required secrets are not set
   * (E_SECRET_MISSING), so nothing is migrated or switched.
   */
  preflight(tenantId: string, appId: string, manifest: RootstockManifest): Promise<void>;
  /**
   * Apply the pending migrations of one SQL binding before a deployment becomes active: all of them
   * in one transaction, so a failure changes nothing. dryRun applies and rolls back (draft promote).
   * Throws E_MIGRATION_FAILED or E_MIGRATION_CHANGED.
   */
  migrate(
    tenantId: string,
    appId: string,
    binding: string,
    migrations: { name: string; sql: string }[],
    options?: { dryRun?: boolean },
  ): Promise<{ schemaVersion: number; applied: string[] }>;
  /** After the active pointer switched: take over the manifest's schedules and queue settings. */
  activate(tenantId: string, appId: string, manifest: RootstockManifest): Promise<void>;
  /** The app was uninstalled: stop its schedules and queue deliveries. Data stays for the retention period. */
  uninstall(tenantId: string, appId: string): Promise<void>;
  /**
   * Delete an app's data: the given own resources (every one any of its deployments declared)
   * and its state object (decisions, secrets, queues, schedules). Blob contents are deleted in
   * the background. Control calls it only for an app without an active deployment.
   */
  purge(tenantId: string, appId: string, resources: { type: "sql" | "kv" | "blob" | "queue"; binding: string }[]): Promise<void>;
  /**
   * Point-in-time bookmarks of an app's SQL databases and KV namespaces among the given resources
   * (blob contents have no history, so blobs are left out): now, or at a past time.
   */
  bookmarks(tenantId: string, appId: string, resources: { type: "sql" | "kv" | "blob" | "queue"; binding: string }[], at?: number): Promise<RestorePoint[]>;
  /**
   * Bring each resource back to its bookmark. E_UNSUPPORTED where the platform cannot (workerd);
   * a resource restored before a failure stays restored, so control restores before switching code.
   */
  restore(tenantId: string, appId: string, points: RestorePoint[]): Promise<void>;
  /** Import (import.ts): the migrations an exported database had applied. */
  setMigrations(tenantId: string, appId: string, binding: string, records: { name: string; sha256: string; appliedAt: number }[]): Promise<void>;
  /** Import one file of an export into a resource; control checks that an import is in progress. */
  importSql(tenantId: string, appId: string, binding: string, body: ReadableStream<Uint8Array>): Promise<{ statements: number }>;
  importKv(tenantId: string, appId: string, binding: string, body: ReadableStream<Uint8Array>): Promise<{ entries: number }>;
  importBlob(
    tenantId: string,
    appId: string,
    binding: string,
    key: string,
    body: ReadableStream<Uint8Array>,
    options: { size?: number; contentType?: string; meta?: Record<string, string> },
  ): Promise<{ key: string; size: number }>;
  /** Delete a shared resource of a tenant (the tenant is being deleted). */
  purgeShared(tenantId: string, type: "kv" | "blob", name: string): Promise<void>;
  /** Deliver a purge-user event to an app. */
  purgeUser(tenantId: string, appId: string, userId: string): Promise<PlatformEventOutcome>;
  /** Handle the resource, secret, queue, usage and export parts of the admin API; undefined when the path is not infra's. */
  handle(request: Request, url: URL, tenantId: string): Promise<Response | undefined>;
}

/** A resource's point-in-time bookmark. */
export interface RestorePoint {
  type: "sql" | "kv";
  binding: string;
  /** KV: the shard (shards.ts); absent for the namespace's base and for SQL. */
  shard?: number;
  bookmark: string;
}

/** What infra needs from the other modules. */
export interface InfraDeps {
  /** Shared resources (infra:<type>:<name>) are granted through the app's grant. Default: createAuth(env). */
  auth?: Pick<Auth, "appPermissions" | "infraGrants">;
}

/**
 * Platform events into an app worker. The runtime exports a WorkerEntrypoint named
 * EVENTS_ENTRYPOINT implementing it; infra's schedulers call it through ctx.exports. It resolves
 * the active deployment, loads the app with appPrincipal and POSTs to /__rootstock/events/<type>.
 */
export interface Events {
  deliver(tenantId: string, appId: string, event: PlatformEvent): Promise<PlatformEventOutcome>;
}

export const EVENTS_ENTRYPOINT = "EventsEntrypoint";

/** Wall-clock limit of a platform event in an app worker. */
export const EVENT_WALL_MS = 10 * 60_000;
/** How long a scheduler waits for a delivery: longer than the event may run, so the runtime's own limit ends it first. */
export const DELIVERY_TIMEOUT_MS = EVENT_WALL_MS + 30_000;
/**
 * How long one alarm keeps starting deliveries; then it waits for those that run and leaves the rest to the
 * next alarm. With DELIVERY_TIMEOUT_MS this keeps an alarm under Cloudflare's 15 minutes for alarm handlers.
 */
export const ALARM_START_MS = 3 * 60_000;
/** Outcome codes of a delivery the app never received because it is offline: no attempt is counted. */
export const OFFLINE_CODES: readonly string[] = ["E_APP_SUSPENDED", "E_NO_DEPLOYMENT"];
/** How long deliveries to an offline app wait before they are tried again. */
export const OFFLINE_RETRY_MS = 15_000;

/** src/runtime */
export interface Runtime {
  /**
   * Run a request on an app's active deployment with the given principal. The runtime loads the
   * worker on first use (and asks infra for its env then, not per request), strips nothing and
   * adds the principal and request id headers. wallMs: its wall clock (default the request's; an
   * App → App call gets what is left of its caller's).
   */
  /** With timing, the response carries Server-Timing entries for the app and its binding calls. */
  invoke(app: ActiveApp, request: Request, principal: Principal, wallMs?: number, timing?: boolean): Promise<Response>;
}

/**
 * What the runtime needs from the other modules. src/runtime exports
 * createRuntime(env: PlatformEnv, ctx: { exports: Record<string, unknown> }, deps: RuntimeDeps): Runtime.
 */
export interface RuntimeDeps {
  infra: Infra;
  auth: Auth;
  control: Control;
}
