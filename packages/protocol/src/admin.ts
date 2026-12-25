import type { AppGrant, Permission, TenantAuthPolicy, UserConsent } from "./grant.js";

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
 *   PUT    /v1/apps/{appId}/resources                   ResourceDecision[] (replaces all decisions)
 *   GET    /v1/apps/{appId}/resources                   ResourceState[]
 *   GET    /v1/apps/{appId}/secrets                     SecretInfo[]
 *   PUT    /v1/apps/{appId}/secrets/{name}              { value }; write only; GET returns metadata
 *   DELETE /v1/apps/{appId}/secrets/{name}
 *   GET    /v1/apps/{appId}/queues                      QueueInfo[]
 *   GET    /v1/apps/{appId}/queues/{binding}/dead-letter    DeadLetter[] (?limit, ?cursor)
 *   POST   /v1/apps/{appId}/queues/{binding}/dead-letter/replay   { ids? } → { replayed }
 *   DELETE /v1/apps/{appId}/queues/{binding}/dead-letter   { ids? } → { deleted }
 *   GET    /v1/apps/{appId}/schedules                   ScheduleInfo[]
 *   GET    /v1/apps/{appId}/usage                       AppUsage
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

/** A resource of the active manifest, with the decision in force and the quota that applies. */
export interface ResourceState {
  binding: string;
  type: "sql" | "kv" | "blob" | "queue";
  /** For shared resources: the name in grants ("infra:<type>:<name>"). */
  shared?: string;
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
  maxRetries: number;
  deadLetterEnabled: boolean;
}

export interface DeadLetter {
  id: string;
  body: unknown;
  attempts: number;
  /** Epoch milliseconds. */
  timestamp: number;
  failedAt: number;
  error?: string;
}

export interface ScheduleInfo {
  name: string;
  cron: string;
  timezone: string;
  /** Epoch milliseconds; absent when the cron never matches again. */
  nextRun?: number;
  lastRun?: number;
  lastStatus?: "ok" | "failed" | "skipped";
  running: boolean;
}

export interface AppUsage {
  appId: string;
  resources: Record<
    string,
    { type: "sql" | "kv" | "blob" | "queue"; bytes?: number; quota?: number; objects?: number; reads?: number; writes?: number; backlog?: number }
  >;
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

export type { AppGrant, UserConsent, TenantAuthPolicy, Permission };
