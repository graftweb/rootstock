/*
 * Contracts between the server's modules. Each directory implements its part; the gateway
 * composes them. Change a contract here, in its own commit, before relying on the change.
 */
import type { Deployment, Permission, Principal, RootstockManifest } from "@graftweb/rootstock-protocol";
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
  /** A call from inside an app worker to the host backend: a short-lived token with aud "host", and the tenant's host URL. */
  hostToken(from: Principal, caller: { tenantId: string; appId: string }, options: { as?: "app"; userId?: string }): Promise<{ token: string; url: string }>;
  /** The current AppGrant.appPermissions of an app, [] without a grant (shared infra resources check it). */
  appPermissions(tenantId: string, appId: string): Promise<Permission[]>;
  /** The principal for platform events (cron, queue): kind "app". */
  appPrincipal(tenantId: string, appId: string, requestId: string): Principal;
  /** Handle /v1/token, /.well-known/jwks.json and the auth part of the admin API; undefined when the path is not auth's. */
  handle(request: Request, url: URL): Promise<Response | undefined>;
}

/** What auth needs from the other modules. src/auth exports createAuth(env: PlatformEnv, deps?: AuthDeps): Auth. */
export interface AuthDeps {
  /** The manifest of an app's active deployment (token exchange and auth-requests need it). */
  manifest?(tenantId: string, appId: string): Promise<RootstockManifest | undefined>;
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

/** src/infra */
export interface Infra {
  /**
   * The env an app worker gets for a deployment: one entry per granted resource, secret and var,
   * each a stub bound with props that fix tenant, app and binding.
   */
  appEnv(tenantId: string, appId: string, manifest: RootstockManifest, ctx: { exports: Record<string, unknown> }): Promise<Record<string, unknown>>;
  /** Apply pending migrations of a package before its deployment becomes active. Throws E_MIGRATION_* on failure. */
  migrate(tenantId: string, appId: string, migrations: { name: string; sql: string }[]): Promise<{ schemaVersion: number }>;
  /** Handle the resource, secret, usage and export parts of the admin API; undefined when the path is not infra's. */
  handle(request: Request, url: URL, tenantId: string): Promise<Response | undefined>;
}

/** src/runtime */
export interface Runtime {
  /** Run a request on an app's active deployment with the given principal. */
  invoke(env: PlatformEnv, app: ActiveApp, appEnv: Record<string, unknown>, request: Request, principal: Principal): Promise<Response>;
}
