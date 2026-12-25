/*
 * Contracts between the server's modules. Each directory implements its part; the gateway
 * composes them. Change a contract here, in its own commit, before relying on the change.
 */
import type { Deployment, Permission, PlatformEvent, PlatformEventOutcome, Principal, RootstockManifest } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "./env.js";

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
  /** An admin API request: verify private_key_jwt or an admin key. Resolves to the tenant it acts for. */
  admin(request: Request): Promise<{ tenantId: string }>;
  /** A call from inside an app worker to another app: compute the principal the target sees. */
  delegate(from: Principal, caller: { tenantId: string; appId: string }, target: { appId: string; manifest: RootstockManifest }, options: { as?: "app"; userId?: string }): Promise<Principal>;
  /** A call from inside an app worker to the host backend: a short-lived token with aud "host". */
  hostToken(from: Principal, caller: { tenantId: string; appId: string }, options: { as?: "app"; userId?: string }): Promise<string>;
  /** The principal for platform events (cron, queue): kind "app". */
  appPrincipal(tenantId: string, appId: string, requestId: string): Principal;
  /** Handle /v1/token, /.well-known/jwks.json and the auth part of the admin API; undefined when the path is not auth's. */
  handle(request: Request, url: URL): Promise<Response | undefined>;
}

/** src/control */
export interface Control {
  /** The active deployment of an app and what the loader needs to run it. */
  active(tenantId: string, appId: string): Promise<ActiveApp | undefined>;
  /** Handle the deployment part of the admin API; undefined when the path is not control's. */
  handle(request: Request, url: URL, tenantId: string): Promise<Response | undefined>;
}

export interface ActiveApp {
  deployment: Deployment;
  manifest: RootstockManifest;
  /** Loader code, without env and globalOutbound (the runtime adds them). */
  modules: Record<string, string>;
  mainModule: string;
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
  /** Handle the resource, secret, queue, usage and export parts of the admin API; undefined when the path is not infra's. */
  handle(request: Request, url: URL, tenantId: string): Promise<Response | undefined>;
}

/** What infra needs from the other modules. */
export interface InfraDeps {
  /** Shared resources (infra:<type>:<name>) are granted through the app's grant. Default: createAuth(env). */
  auth?: { appPermissions(tenantId: string, appId: string): Promise<Permission[]> };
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

/** src/runtime */
export interface Runtime {
  /** Run a request on an app's active deployment with the given principal. */
  invoke(env: PlatformEnv, app: ActiveApp, appEnv: Record<string, unknown>, request: Request, principal: Principal): Promise<Response>;
}
