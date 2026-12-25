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
  /** Per (tenant, app, binding) or per shared name: key-value (infra). */
  KV: DurableObjectNamespace;
  /** Per (tenant, app): queues, schedules and their alarms; secrets (infra). */
  APPSTATE: DurableObjectNamespace;
  /** Blob storage: an R2 bucket on Cloudflare, a writable disk service on workerd (infra wraps both). */
  BLOBS: R2Bucket | Fetcher;
  /** Public base URL of the gateway, also the issuer of Rootstock tokens. */
  ROOTSTOCK_URL: string;
  /** Key-encryption key for secrets and signing keys (base64, 32 bytes). */
  ROOTSTOCK_KEK: string;
  /** Development and single-tenant deployments: "tenant:key" pairs, comma separated, accepted as admin API keys. */
  ROOTSTOCK_ADMIN_KEYS?: string;
  /** The operator API key (PUT/GET/DELETE /v1/tenants/{id}). Without it the operator API is closed. */
  ROOTSTOCK_OPERATOR_KEY?: string;
}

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
}

export interface WorkerStub {
  getEntrypoint(name?: string, options?: { props?: unknown }): Fetcher;
}
