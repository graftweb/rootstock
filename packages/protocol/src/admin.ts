import type { AppGrant, Permission, TenantAuthPolicy, UserConsent } from "./grant.js";
import type { ScopeDeclaration } from "./manifest.js";

/*
 * The admin API the host backend calls (base: <gateway>/v1). Authentication: private_key_jwt
 * with the tenant's key, or a static API key in development and single-tenant deployments.
 *
 *   PUT    /v1/apps/{appId}/packages/{digest}           upload a .rootstock (idempotent)
 *   POST   /v1/apps/{appId}/deployments                 deploy a digest: migrate, then switch
 *   GET    /v1/apps/{appId}/deployments                 history; the active one is marked
 *   POST   /v1/apps/{appId}/rollback                    { to, allowSchemaMismatch? }
 *   POST   /v1/apps/{draftId}/promote                   the draft's package becomes the next deployment of its app
 *   DELETE /v1/apps/{appId}                             uninstall (data kept for the retention period)
 *   GET    /v1/apps/{appId}/auth-requests               what the active version asks for, and the difference to the grant
 *   GET    /v1/apps/{appId}/describe                    scopes, version, optional API description
 *   PUT    /v1/apps/{appId}/grant                       If-Match: revision
 *   DELETE /v1/apps/{appId}/grant
 *   PUT    /v1/apps/{appId}/resources                   ResourceDecision[]
 *   PUT    /v1/apps/{appId}/secrets/{name}              write only; GET returns metadata
 *   DELETE /v1/apps/{appId}/secrets/{name}
 *   GET    /v1/apps/{appId}/usage
 *   GET    /v1/apps/{appId}/logs
 *   GET    /v1/apps/{appId}/export                      a ZIP of the app's data
 *   PUT    /v1/users/{userId}/consents/{appId}
 *   DELETE /v1/users/{userId}/consents/{appId}
 *   POST   /v1/users/{userId}/revoke                    { before?: epoch ms }
 *   PUT    /v1/host-scopes                              scopes the host backend offers to apps
 *   PUT    /v1/policy                                   TenantAuthPolicy
 *   POST   /v1/token                                    token exchange (no admin credentials; the assertion authenticates)
 *   GET    /.well-known/jwks.json                       Rootstock's public keys
 */

export type DeploymentStatus = "pending" | "migrating" | "activating" | "active" | "superseded" | "failed";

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
  error?: { code: string; message: string };
}

export interface DeployRequest {
  digest: string;
  /** Deploy only if the active deployment is still this one. */
  expectedActive?: string | null;
}

export interface RollbackRequest {
  to: string;
  allowSchemaMismatch?: boolean;
}

export interface ResourceDecision {
  binding: string;
  granted: boolean;
  /** Bytes; the host may lower what was asked. */
  quota?: number;
  access?: "r" | "rw";
  reason?: string;
}

export interface SecretInfo {
  name: string;
  set: boolean;
  updatedAt?: number;
  /** A short fingerprint of the value, never the value. */
  fingerprint?: string;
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
  api?: { format: "openapi"; document: Record<string, unknown> } | { format: "markdown"; text: string };
}

export type { AppGrant, UserConsent, TenantAuthPolicy, Permission };
