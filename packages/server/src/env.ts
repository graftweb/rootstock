/**
 * Bindings of the platform worker. The same names on workerd (generated config) and on
 * Cloudflare (wrangler configuration).
 */
export interface PlatformEnv {
  /** Loads app workers. */
  LOADER: WorkerLoader;
  /** Per tenant: tenants, apps, packages, deployments, active pointers (control). */
  REGISTRY: DurableObjectNamespace;
  /** Per tenant: issuer and JWKS, grants, consents, revocations, replay cache (auth). */
  AUTH: DurableObjectNamespace;
  /** Per (tenant, app, binding): an app's SQL database (infra). */
  SQL: DurableObjectNamespace;
  /** Per (tenant, app, binding) or per shared name: key-value, and the metadata of blob bindings (infra). */
  KV: DurableObjectNamespace;
  /** Per (tenant, app): resource decisions, secrets, schedules and their alarm (infra). */
  APPSTATE: DurableObjectNamespace;
  /** Per (tenant, app, queue binding): a queue's messages, dead letters and delivery (infra). */
  QUEUES: DurableObjectNamespace;
  /** Per (tenant, app): the app's log of requests, events and console output (observe). */
  LOGS: DurableObjectNamespace;
  /** Per app and per tenant: the global rate-limit buckets (src/ratelimit.ts). Without it every limit counts per isolate. */
  RATELIMIT?: DurableObjectNamespace;
  /** Blob storage: an R2 bucket on Cloudflare, a writable disk service on workerd (infra wraps both). */
  BLOBS: R2Bucket | Fetcher;
  /** Cloudflare: an Analytics Engine dataset that gets each metering batch as a data point (optional). */
  METRICS?: { writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void };
  /** Public base URL of the gateway, also the issuer of Rootstock tokens. */
  ROOTSTOCK_URL: string;
  /** Key-encryption key for secrets and signing keys (base64, 32 bytes). */
  ROOTSTOCK_KEK: string;
  /** Development and single-tenant deployments: "tenant:key" pairs, comma separated, accepted as admin API keys. */
  ROOTSTOCK_ADMIN_KEYS?: string;
  /** The operator API key (PUT/GET/DELETE /v1/tenants/{id}). Without it the operator API is closed. */
  ROOTSTOCK_OPERATOR_KEY?: string;
  /** Days an uninstalled app's data is kept before it is purged (default 30; "0": until DELETE /v1/apps/{id}/data). */
  ROOTSTOCK_RETENTION_DAYS?: string;
  /**
   * Where app workers' granted egress goes: a network that reaches public addresses only (workerd: a
   * network service with allow ["public"]). Without it egress is refused, unless ROOTSTOCK_EGRESS is "direct".
   */
  PUBLIC_NET?: Fetcher;
  /**
   * "direct": without PUBLIC_NET, granted egress uses the platform's own fetch(). Only for Cloudflare,
   * where workers cannot reach private networks; on workerd a host name resolving to a private
   * address would be reachable.
   */
  ROOTSTOCK_EGRESS?: "direct";
  /**
   * "cloudflare" in the Cloudflare deployment's configuration (wrangler.jsonc): what runs where can be asked
   * (GET /v1/tenants/{id}/placement) also for requests that come through a service binding, which carry no
   * request.cf.
   */
  ROOTSTOCK_PLATFORM?: "cloudflare";
  /**
   * Origins the platform's own requests reach through a service binding instead of fetch(), JSON:
   * { "https://erp.example.com": "HOST_ERP" } with HOST_ERP a service binding of the platform worker
   * (src/outbound.ts). On Cloudflare, for a host that is a Worker of the same account.
   */
  ROOTSTOCK_SERVICE_ORIGINS?: string;
  /**
   * The request header that carries the client's address, set by the platform in front of the
   * gateway: "cf-connecting-ip" on Cloudflare, the reverse proxy's header (such as x-real-ip) on
   * workerd. Without it no limit is kept per address.
   */
  ROOTSTOCK_CLIENT_IP_HEADER?: string;
  /**
   * App origins (optional): a template such as "https://{key}.rsapps.example". Each app is then also served
   * on a host name of its own (src/gateway/origins.ts), where it may set cookies and serve documents
   * unsandboxed. The domain must be a site of its own (not the host's, not Graft's runtime origin) with a
   * wildcard DNS record and certificate. Without it every app is served on the gateway's origin only.
   */
  ROOTSTOCK_APP_ORIGIN?: string;
  /** Overrides of the rate limits, JSON: { "app": { "rate": 100, "burst": 200 }, … } (src/ratelimit.ts). */
  ROOTSTOCK_RATE_LIMITS?: string;
  /**
   * Overrides of the circuit breaker's policy, JSON with any of strikes, windowSeconds, restarts,
   * restartWindowSeconds (0 turns a group off). Default: 10 timeouts or limit errors within 5 minutes,
   * or 2 attributed restarts within an hour.
   */
  ROOTSTOCK_BREAKER?: string;
  /**
   * "stdout": log a line when an app invocation starts and ends, so the watchdog of rootstock serve
   * can tell which app held up a process it restarts. Set by the workerd config; not for Cloudflare.
   */
  ROOTSTOCK_INFLIGHT_LOG?: "stdout";
  /**
   * How long an isolate reuses what it read of a tenant's grants, consents, revocations and policy, in
   * milliseconds (default 2000; "0" reads on every request). Changes made in other isolates take effect
   * within it.
   */
  ROOTSTOCK_AUTH_CACHE_MS?: string;
  /**
   * Operations holding megabytes in memory (package uploads, blob streams of unknown length on R2) at
   * a time per isolate (default 2; src/largeops.ts). The others wait their turn.
   */
  ROOTSTOCK_LARGE_OPS?: string;
  /**
   * rootstock serve split into processes: the Durable Object namespaces this process does not hold,
   * JSON mapping each binding to the service binding of the process that does (objects.ts). Those
   * namespace bindings are then absent from this env. Not for Cloudflare.
   */
  ROOTSTOCK_OBJECTS?: string;
  /**
   * rootstock serve split into processes, in the process holding APPSTATE: JSON list of the service
   * bindings that deliver platform events into apps (each worker process's EventsEntrypoint).
   * Without it, events go to this process's own EventsEntrypoint.
   */
  ROOTSTOCK_EVENTS?: string;
}

/**
 * Class names of the platform's Durable Objects, exported from the server's entry module. The
 * workerd config generator and the wrangler configuration both use these names; on Cloudflare a
 * rename needs a renamed_classes migration. All are SQLite-backed.
 */
export const DURABLE_OBJECT_CLASSES = {
  REGISTRY: "RegistryObject",
  AUTH: "AuthObject",
  SQL: "SqlObject",
  KV: "KvObject",
  APPSTATE: "AppStateObject",
  LOGS: "LogObject",
  RATELIMIT: "RateLimitObject",
  QUEUES: "QueueObject",
} as const satisfies Record<DurableObjectBinding, string>;

export type DurableObjectBinding = "REGISTRY" | "AUTH" | "SQL" | "KV" | "APPSTATE" | "LOGS" | "RATELIMIT" | "QUEUES";

/** The subset of the Worker Loader binding Rootstock uses (workerd `workerLoader`, Cloudflare Dynamic Worker Loader). */
export interface WorkerLoader {
  get(name: string, getCode: () => Promise<WorkerCode> | WorkerCode): WorkerStub;
}

export interface WorkerCode {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, string | { js: string } | { wasm: ArrayBuffer } | { json: unknown } | { text: string }>;
  env?: Record<string, unknown>;
  /** null: no network from global fetch(); a Fetcher: every global fetch() goes to it. */
  globalOutbound?: Fetcher | null;
  /** Per-invocation limits; on Cloudflare these are the only ones a loader can set. */
  limits?: WorkerLimits;
}

export interface WorkerLimits {
  cpuMs?: number;
  subRequests?: number;
}

export interface WorkerStub {
  /** With limits in both the code and here, the lower of each applies. */
  getEntrypoint(name?: string | null, options?: { props?: unknown; limits?: WorkerLimits }): Fetcher;
}
