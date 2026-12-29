/*
 * The registry of one tenant: packages (by digest), apps, deployments and each app's active
 * pointer. One SQLite Durable Object per tenant, so every pointer switch is a local transaction:
 * the compare-and-swap the deployment state machine relies on.
 *
 * It also runs the data lifecycle: the purge of an uninstalled app's data (on request, or when
 * the retention period ends) and the deletion of the tenant, both driven by its alarm.
 */
import { DurableObject } from "cloudflare:workers";
import {
  RootstockError,
  type AppDataPurge,
  type AppDataStatus,
  type AppSuspension,
  auditSource,
  type AuditActor,
  type AuditEntry,
  type AuditPage,
  type AuditSource,
  type CanaryOptions,
  type CanaryState,
  type Deployment,
  type DeploymentCheck,
  type DeploymentGroup,
  type DeploymentGroupStatus,
  type DeploymentHistory,
  type DeploymentStatus,
  type ErrorCode,
  type RootstockManifest,
  type Strike,
  type StrikeKind,
  type Suspension,
  type UsageAlertRule,
} from "@graftweb/rootstock-protocol";
import { colo } from "../colo.js";
import type { PlatformEnv } from "../env.js";
import type { AppLimitSettings, StoredAppRateLimits } from "../ratelimit.js";
import { createInfra } from "../infra/index.js";
import { cooldownMs, type BreakerPolicy } from "./breaker.js";
import { currentCode, withLegacyCanary, withOccurredAt, withSuspendedAt } from "../legacy.js";

/** Audit entries kept per tenant, and for how long. */
export const AUDIT_MAX_ENTRIES = 100_000;
export const AUDIT_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;

export type NewAuditEntry = Omit<AuditEntry, "id" | "source">;

/** The tenant's usage alerts as stored: the webhook's secret sealed with the KEK (base64). */
export interface StoredUsageAlerts {
  url: string;
  rules: UsageAlertRule[];
  updatedAt: number;
  iv: string;
  ciphertext: string;
}

export interface AuditQuery {
  limit: number;
  after?: number;
  before?: number;
  appId?: string;
  action?: string;
  source?: AuditSource;
}

/** package_files rows of an upload not yet committed have this prefix and the upload's id as digest. */
const STAGED = "upload:";
/** An upload staged this long without being committed is dropped. */
const STALE_UPLOAD_MS = 60 * 60 * 1000;
/** A deployment stuck in pending, migrating, checking or activating this long no longer blocks the next one (a canary blocks until it ends). */
export const STALE_DEPLOYMENT_MS = 15 * 60 * 1000;
/** A purge that started this long ago and did not finish no longer blocks deployments. */
export const STALE_PURGE_MS = 15 * 60 * 1000;
/** A scheduled purge that failed is tried again after this delay. */
const PURGE_RETRY_MS = 5 * 60 * 1000;
/** Apps purged per alarm while the tenant is being deleted. */
const DELETE_BATCH = 10;

type OwnResource = AppDataPurge["resources"][number];

/** One row of a package file: files are split into chunks, numbered from 0, so that no row is over 2 MB. */
export interface PackageChunk {
  path: string;
  chunk: number;
  data: Uint8Array;
}

export interface StoredPackage {
  digest: string;
  manifest: RootstockManifest;
  size: number;
  createdAt: number;
  /** Taken from the operator's catalog: the files are the catalog's, not stored here. */
  catalog?: true;
}

export interface BeginDeployment {
  appId: string;
  digest: string;
  version: string;
  schemaVersion: number;
  /** When set (null: no active deployment), begin fails with E_CONFLICT unless the active one is this. */
  expectedActive?: string | null;
  /** A restore: the deployment whose prior state it brings back. */
  restoredBefore?: string;
}

/** Why a deployment group failed. */
export interface GroupError {
  code: string;
  message: string;
  /** The app whose step failed. */
  appId?: string;
  detail?: Record<string, unknown>;
}

export interface StrikeInput {
  kind: StrikeKind;
  /** The deployment that was active; a strike against another one is ignored. */
  deployment: string;
  requestId?: string;
  cause?: string;
  /** Who made the request (Strike.caller); absent for events and restarts. */
  caller?: string;
}

/** A change of the circuit breaker's state, for the app's log and the tenant's webhook. */
export interface BreakerChange {
  type: "app.suspended" | "app.resumed";
  appId: string;
  deployment: string;
  suspension?: Suspension;
  at: number;
}

/** Whether an invocation of a suspended app may run, as a probe. */
export interface ProbeTicket {
  allowed: boolean;
  /** It runs as a probe (absent: the app is not suspended). */
  probe?: boolean;
  /** The suspension when it may not. */
  suspension?: Suspension;
}

/** What the gateway needs to send a share of an app's requests to its canary. */
export interface CanaryRoute {
  deployment: Deployment;
  manifest: RootstockManifest;
  percent: number;
}

/** The pointer of an app: its active deployment, a running canary, and a suspension. */
export interface Pointer {
  deployment: Deployment;
  manifest: RootstockManifest;
  /** The app's own rate limits and its ceiling, when it has any. */
  rateLimits?: StoredAppRateLimits;
  suspended?: Suspension;
  canary?: CanaryRoute;
  /** The tenant's location hint (TenantLocation), for the objects the app's requests create. */
  location?: string;
}

/** A canary that ended: promoted ones still need infra's activation (schedules, queues). */
export interface CanaryEnd {
  deployment: Deployment;
  manifest: RootstockManifest;
  outcome: NonNullable<CanaryState["outcome"]>;
}

type Row = Record<string, SqlStorageValue>;

/**
 * Errors do not keep their code across RPC, so methods that can fail return this and control
 * turns it back into a RootstockError.
 */
export type Result<T> = { ok: true; value: T } | { ok: false; error: { code: ErrorCode; message: string; detail?: Record<string, unknown> } };

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const err = (code: ErrorCode, message: string, detail?: Record<string, unknown>): Result<never> => ({ ok: false, error: { code, message, detail } });

export class RegistryObject extends DurableObject<PlatformEnv> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: PlatformEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.schema();
  }

  private schema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS packages (digest TEXT PRIMARY KEY, manifest TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS package_files (digest TEXT NOT NULL, path TEXT NOT NULL, chunk INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (digest, path, chunk));
      CREATE TABLE IF NOT EXISTS package_uploads (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS apps (app_id TEXT PRIMARY KEY, active TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS deployments (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, digest TEXT NOT NULL, version TEXT NOT NULL,
        schema_version INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
        activated_at INTEGER, error TEXT, expected_active TEXT
      );
      CREATE INDEX IF NOT EXISTS deployments_app ON deployments (app_id, created_at);
      CREATE TABLE IF NOT EXISTS usage_alerts (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, action TEXT NOT NULL, app_id TEXT, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audit_app ON audit (app_id, seq) WHERE app_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS audit_at ON audit (at);
      CREATE TABLE IF NOT EXISTS strikes (app_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, deployment TEXT NOT NULL, request_id TEXT, cause TEXT);
      CREATE INDEX IF NOT EXISTS strikes_app ON strikes (app_id, at);
      CREATE TABLE IF NOT EXISTS suspensions (app_id TEXT PRIMARY KEY, deployment TEXT NOT NULL, since INTEGER NOT NULL, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lifecycle (app_id TEXT PRIMARY KEY, purge_at INTEGER, purging_since INTEGER, purged_at INTEGER);
      CREATE TABLE IF NOT EXISTS imports (app_id TEXT PRIMARY KEY, touched_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS imported_resources (app_id TEXT NOT NULL, type TEXT NOT NULL, binding TEXT NOT NULL, PRIMARY KEY (app_id, type, binding));
      CREATE TABLE IF NOT EXISTS deployment_groups (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, status TEXT NOT NULL, activated_at INTEGER, error TEXT, rollback_of TEXT, items TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bookmarks (deployment_id TEXT NOT NULL, type TEXT NOT NULL, binding TEXT NOT NULL, shard INTEGER NOT NULL, bookmark TEXT NOT NULL,
        PRIMARY KEY (deployment_id, type, binding, shard));
    `);
    // Columns added after the table first shipped.
    const columns = new Set(this.sql.exec<{ name: string }>("PRAGMA table_info(deployments)").toArray().map((c) => c.name));
    for (const [name, type] of [["migrated_at", "INTEGER"], ["check_result", "TEXT"], ["canary", "TEXT"]] as const) {
      if (!columns.has(name)) this.sql.exec(`ALTER TABLE deployments ADD COLUMN ${name} ${type}`);
    }
    const appColumns = new Set(this.sql.exec<{ name: string }>("PRAGMA table_info(apps)").toArray().map((c) => c.name));
    if (!appColumns.has("rate_limits")) this.sql.exec("ALTER TABLE apps ADD COLUMN rate_limits TEXT");
    this.addColumn("deployments", "restored_before", "TEXT");
    this.addColumn("deployments", "group_id", "TEXT");
    this.addColumn("lifecycle", "restored_at", "INTEGER");
    this.addColumn("lifecycle", "restored_version", "INTEGER");
    this.addColumn("strikes", "caller", "TEXT");
    this.addColumn("packages", "catalog", "INTEGER NOT NULL DEFAULT 0");
    // Suspensions in a row, probes passed since the cooldown, and the probes running: [{ id, exp }].
    this.addColumn("suspensions", "level", "INTEGER NOT NULL DEFAULT 1");
    this.addColumn("suspensions", "passed", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("suspensions", "leases", "TEXT NOT NULL DEFAULT '[]'");
    // Entries from before apps wrote any: their source by their actor, once.
    this.addColumn("audit", "source", "TEXT");
    this.sql.exec("CREATE INDEX IF NOT EXISTS audit_source ON audit (source, seq)");
    if (this.meta("audit_source") === undefined) {
      this.sql.exec("UPDATE audit SET source = CASE json_extract(data, '$.actor.kind') WHEN 'platform' THEN 'platform' WHEN 'app' THEN 'app' ELSE 'admin' END WHERE source IS NULL");
      this.setMeta("audit_source", "1");
    }
  }

  /** Columns added after a table was first created. */
  private addColumn(table: string, column: string, type: string): void {
    const has = this.sql.exec<Row>(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`, column).toArray().length > 0;
    if (!has) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  // ---- usage alerts (observe/webhook.ts) ----

  usageAlerts(): StoredUsageAlerts | null {
    const row = this.sql.exec<Row>("SELECT value FROM usage_alerts WHERE key = 'config'").toArray()[0];
    return row ? (JSON.parse(row.value as string) as StoredUsageAlerts) : null;
  }

  putUsageAlerts(value: StoredUsageAlerts): void {
    this.sql.exec("INSERT OR REPLACE INTO usage_alerts VALUES ('config', ?)", JSON.stringify(value));
  }

  deleteUsageAlerts(): boolean {
    return this.sql.exec("DELETE FROM usage_alerts WHERE key = 'config'").rowsWritten > 0;
  }

  // ---- audit (append only: nothing changes or deletes an entry but its age) ----

  appendAudit(entry: NewAuditEntry): void {
    this.sql.exec("INSERT INTO audit (at, action, app_id, source, data) VALUES (?, ?, ?, ?, ?)", entry.occurredAt, entry.action, entry.appId ?? null, auditSource(entry.actor), JSON.stringify(entry));
    const last = this.sql.exec<{ seq: number }>("SELECT max(seq) AS seq FROM audit").one().seq;
    // Two range deletes on indexes: one with OR would scan the table.
    this.sql.exec("DELETE FROM audit WHERE seq <= ?", last - AUDIT_MAX_ENTRIES);
    this.sql.exec("DELETE FROM audit WHERE at < ?", Date.now() - AUDIT_RETENTION_MS);
  }

  audit(q: AuditQuery): AuditPage {
    const where: string[] = [];
    const args: SqlStorageValue[] = [];
    if (q.after !== undefined) where.push("seq > ?"), args.push(q.after);
    if (q.before !== undefined) where.push("seq < ?"), args.push(q.before);
    if (q.appId) where.push("app_id = ?"), args.push(q.appId);
    if (q.action) where.push("action = ?"), args.push(q.action);
    if (q.source) where.push("source = ?"), args.push(q.source);
    const order = q.after !== undefined ? "ASC" : "DESC";
    const rows = this.sql
      .exec<{ seq: number; data: string }>(`SELECT seq, data FROM audit ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seq ${order} LIMIT ?`, ...args, q.limit)
      .toArray();
    if (order === "DESC") rows.reverse();
    const items = rows.map((r): AuditEntry => {
      const entry = withOccurredAt(JSON.parse(r.data) as NewAuditEntry);
      return { id: String(r.seq), ...entry, source: auditSource(entry.actor) };
    });
    const last = items.length ? items[items.length - 1]!.id : q.after !== undefined ? String(q.after) : this.sql.exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM audit").one().seq?.toString();
    return { items, ...(last ? { cursor: last } : {}) };
  }

  // ---- packages ----

  hasPackage(digest: string): StoredPackage | null {
    const row = this.sql.exec<Row>("SELECT * FROM packages WHERE digest = ?", digest).toArray()[0];
    return row ? toPackage(row) : null;
  }

  /**
   * An upload's files arrive in batches, unpacked one at a time, and are staged under the upload's
   * id until commitPackage. Uploads neither committed nor aborted within the hour are dropped here.
   */
  stagePackageFiles(upload: string, chunks: PackageChunk[]): void {
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      for (const { id } of this.sql.exec<{ id: string }>("SELECT id FROM package_uploads WHERE created_at < ?", now - STALE_UPLOAD_MS).toArray()) this.dropUpload(id);
      this.sql.exec("INSERT INTO package_uploads (id, created_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING", upload, now);
      for (const c of chunks) this.sql.exec("INSERT INTO package_files (digest, path, chunk, data) VALUES (?, ?, ?, ?)", STAGED + upload, c.path, c.chunk, c.data);
    });
  }

  /** Store a staged upload as the package with this digest. Idempotent: a digest already stored is left as it is. */
  commitPackage(upload: string, digest: string, manifest: RootstockManifest, size: number): StoredPackage {
    return this.ctx.storage.transactionSync(() => {
      const existing = this.hasPackage(digest);
      if (existing) {
        this.dropUpload(upload);
        return existing;
      }
      const createdAt = Date.now();
      this.sql.exec("INSERT INTO packages (digest, manifest, size, created_at) VALUES (?, ?, ?, ?)", digest, JSON.stringify(manifest), size, createdAt);
      this.sql.exec("UPDATE package_files SET digest = ? WHERE digest = ?", digest, STAGED + upload);
      this.sql.exec("DELETE FROM package_uploads WHERE id = ?", upload);
      return { digest, manifest, size, createdAt };
    });
  }

  abortPackage(upload: string): void {
    this.ctx.storage.transactionSync(() => this.dropUpload(upload));
  }

  private dropUpload(upload: string): void {
    this.sql.exec("DELETE FROM package_files WHERE digest = ?", STAGED + upload);
    this.sql.exec("DELETE FROM package_uploads WHERE id = ?", upload);
  }

  /** Every stored package, newest first (the catalog lists its packages so). */
  listPackages(): StoredPackage[] {
    return this.sql.exec<Row>("SELECT * FROM packages ORDER BY created_at DESC, digest").toArray().map(toPackage);
  }

  /** Record a package of the operator's catalog as the tenant's, without its files. Idempotent. */
  takePackage(pkg: StoredPackage): StoredPackage {
    return this.ctx.storage.transactionSync(() => {
      const existing = this.hasPackage(pkg.digest);
      if (existing) return existing;
      const createdAt = Date.now();
      this.sql.exec("INSERT INTO packages (digest, manifest, size, created_at, catalog) VALUES (?, ?, ?, ?, 1)", pkg.digest, JSON.stringify(pkg.manifest), pkg.size, createdAt);
      return { digest: pkg.digest, manifest: pkg.manifest, size: pkg.size, createdAt, catalog: true };
    });
  }

  /**
   * The files of a package whose paths pass the filter (all when no prefixes are given); null for a package taken
   * from the catalog, whose files the catalog holds.
   */
  packageFiles(digest: string, prefixes?: string[]): Record<string, Uint8Array> | null {
    if (this.sql.exec<Row>("SELECT 1 FROM packages WHERE digest = ? AND catalog = 1", digest).toArray().length) return null;
    const parts = new Map<string, Uint8Array[]>();
    for (const row of this.sql.exec<Row>("SELECT path, data FROM package_files WHERE digest = ? ORDER BY path, chunk", digest)) {
      const path = row.path as string;
      if (prefixes && !prefixes.some((p) => path.startsWith(p))) continue;
      const list = parts.get(path) ?? [];
      list.push(new Uint8Array(row.data as ArrayBuffer));
      parts.set(path, list);
    }
    const out: Record<string, Uint8Array> = {};
    for (const [path, list] of parts) out[path] = list.length === 1 ? list[0]! : concat(list);
    return out;
  }

  // ---- deployments ----

  /** The active deployment of an app, its manifest, its suspension if the circuit breaker took it offline, and its canary if one runs. */
  active(appId: string, policy: BreakerPolicy): Pointer | null {
    const row = this.sql
      .exec<Row>("SELECT d.*, p.manifest, a.rate_limits FROM apps a JOIN deployments d ON d.id = a.active JOIN packages p ON p.digest = d.digest WHERE a.app_id = ?", appId)
      .toArray()[0];
    if (!row) return null;
    const out: Pointer = { deployment: toDeployment(row), manifest: JSON.parse(row.manifest as string) as RootstockManifest };
    if (row.rate_limits) out.rateLimits = JSON.parse(row.rate_limits as string) as StoredAppRateLimits;
    const suspended = this.suspended(appId, policy);
    if (suspended) out.suspended = suspended;
    const canary = this.sql
      .exec<Row>("SELECT d.*, p.manifest FROM deployments d JOIN packages p ON p.digest = d.digest WHERE d.app_id = ? AND d.status = 'canary'", appId)
      .toArray()[0];
    if (canary) {
      const deployment = toDeployment(canary);
      out.canary = { deployment, manifest: JSON.parse(canary.manifest as string) as RootstockManifest, percent: deployment.canary!.percent };
    }
    const location = this.meta("location");
    if (location !== undefined) out.location = location;
    return out;
  }

  /** Where this registry runs (Cloudflare's colo), for GET /v1/tenants/{id}/placement. */
  colo(): Promise<string | null> {
    return colo();
  }

  /** The tenant's location hint, as the registration set it; null when it has none. */
  location(): string | null {
    return this.meta("location") ?? null;
  }

  setLocation(hint: string | null): void {
    if (hint === null) this.sql.exec("DELETE FROM meta WHERE key = 'location'");
    else this.setMeta("location", hint);
  }

  /** An app's own rate limits and ceiling; null when the app was never deployed. */
  rateLimitSettings(appId: string): StoredAppRateLimits | null {
    const row = this.sql.exec<Row>("SELECT rate_limits FROM apps WHERE app_id = ?", appId).toArray()[0];
    if (!row) return null;
    return row.rate_limits ? (JSON.parse(row.rate_limits as string) as StoredAppRateLimits) : {};
  }

  /** Replace the app's own limits or its ceiling (null clears it); null when the app was never deployed. */
  setRateLimitSettings(appId: string, part: keyof StoredAppRateLimits, value: AppLimitSettings | null): StoredAppRateLimits | null {
    return this.ctx.storage.transactionSync(() => {
      const current = this.rateLimitSettings(appId);
      if (!current) return null;
      const next: StoredAppRateLimits = { ...current };
      if (value && Object.keys(value).length) next[part] = value;
      else delete next[part];
      this.sql.exec("UPDATE apps SET rate_limits = ? WHERE app_id = ?", Object.keys(next).length ? JSON.stringify(next) : null, appId);
      return next;
    });
  }

  /** Every app the tenant ever deployed (an uninstalled app keeps its row). */
  appIds(): string[] {
    return this.sql.exec<Row>("SELECT app_id FROM apps").toArray().map((r) => String(r.app_id));
  }

  /** Whether the app was ever deployed in this tenant. */
  known(appId: string): boolean {
    return this.sql.exec<Row>("SELECT 1 FROM apps WHERE app_id = ?", appId).toArray().length > 0;
  }

  deployment(appId: string, id: string): Deployment | null {
    const row = this.sql.exec<Row>("SELECT * FROM deployments WHERE app_id = ? AND id = ?", appId, id).toArray()[0];
    return row ? toDeployment(row) : null;
  }

  deployments(appId: string, limit = 50): DeploymentHistory {
    const active = (this.sql.exec<Row>("SELECT active FROM apps WHERE app_id = ?", appId).toArray()[0]?.active as string | null | undefined) ?? null;
    const items = this.sql
      .exec<Row>("SELECT * FROM deployments WHERE app_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", appId, limit)
      .toArray()
      .map(toDeployment);
    return { items, active };
  }

  /**
   * The highest schema version of any deployment of the app that was migrated (even if it failed
   * its check or canary afterwards) or became active, since its data was last purged or restored
   * (and before `until`): what its databases are at, since migrations only move forward.
   */
  schemaHighWater(appId: string, until = Number.MAX_SAFE_INTEGER): number {
    const l = this.sql.exec<Row>("SELECT purged_at, restored_at, restored_version FROM lifecycle WHERE app_id = ?", appId).toArray()[0];
    const purged = (l?.purged_at as number | null | undefined) ?? 0;
    const restored = (l?.restored_at as number | null | undefined) ?? 0;
    const reset = Math.max(purged, restored);
    const base = restored > purged ? ((l?.restored_version as number | null | undefined) ?? 0) : 0;
    const at = "max(coalesce(activated_at, 0), coalesce(migrated_at, 0))";
    const row = this.sql
      .exec<Row>(`SELECT MAX(schema_version) AS v FROM deployments WHERE app_id = ? AND (activated_at IS NOT NULL OR migrated_at IS NOT NULL) AND ${at} >= ? AND ${at} < ?`, appId, reset, until)
      .toArray()[0];
    return Math.max(base, (row?.v as number | null) ?? 0);
  }

  /**
   * Start a deployment in status "migrating". Fails with E_CONFLICT while another deployment of
   * the app is in progress, or when expectedActive is given and is not the active deployment.
   */
  begin(input: BeginDeployment): Result<Deployment> {
    return this.ctx.storage.transactionSync((): Result<Deployment> => {
      const now = Date.now();
      const checked = this.mayBegin(input, now);
      if (!checked.ok) return checked;
      const id = this.insertDeployment(input, now, checked.value);
      return ok(this.deployment(input.appId, id)!);
    });
  }

  /**
   * Start a deployment group: one deployment per item, all in status "migrating", or none when
   * any app may not begin (E_CONFLICT, as begin, with detail.appId).
   */
  beginGroup(inputs: BeginDeployment[], rollbackOf?: string): Result<DeploymentGroup> {
    return this.ctx.storage.transactionSync((): Result<DeploymentGroup> => {
      const now = Date.now();
      const actives: (string | null)[] = [];
      for (const input of inputs) {
        const checked = this.mayBegin(input, now);
        if (!checked.ok) return err(checked.error.code, input.appId + ": " + checked.error.message, { ...checked.error.detail, appId: input.appId });
        actives.push(checked.value);
      }
      const group = groupId(now);
      const items = inputs.map((input, i) => ({ appId: input.appId, digest: input.digest, deployment: this.insertDeployment(input, now, actives[i]!, group) }));
      this.sql.exec("INSERT INTO deployment_groups (id, created_at, status, rollback_of, items) VALUES (?, ?, 'running', ?, ?)", group, now, rollbackOf ?? null, JSON.stringify(items));
      return ok(this.group(group)!);
    });
  }

  /** Whether a deployment of the app may begin now: resolves to the active deployment it starts from. */
  private mayBegin(input: BeginDeployment, now: number): Result<string | null> {
    if (this.meta("deleting") !== undefined) return err("E_CONFLICT", "the tenant is being deleted");
    if (this.purging(input.appId, now)) return err("E_CONFLICT", "the app's data is being purged");
    if (this.importing(input.appId, now)) return err("E_CONFLICT", "the app's data is being imported; finish the import first");
    const abandoned = { code: "E_INTERNAL", message: "the deployment did not finish and was abandoned" };
    this.sql.exec(
      "UPDATE deployments SET status = 'failed', error = ? WHERE app_id = ? AND status IN ('pending', 'migrating', 'checking', 'activating') AND created_at <= ?",
      JSON.stringify(abandoned), input.appId, now - STALE_DEPLOYMENT_MS,
    );
    const busy = this.sql
      .exec<Row>(
        "SELECT id, status FROM deployments WHERE app_id = ? AND status IN ('canary', 'pending', 'migrating', 'checking', 'activating')",
        input.appId,
      )
      .toArray()[0];
    if (busy?.status === "canary") return err("E_CONFLICT", "a canary of this app is running; promote or abort it first (POST /v1/apps/{appId}/canary)", { deployment: busy.id });
    if (busy) return err("E_CONFLICT", "another deployment of this app is in progress", { deployment: busy.id });
    const active = this.activeId(input.appId);
    if (input.expectedActive !== undefined && input.expectedActive !== active) {
      return err("E_CONFLICT", "the active deployment is not the expected one", { active, expectedActive: input.expectedActive });
    }
    return ok(active);
  }

  private insertDeployment(input: BeginDeployment, now: number, active: string | null, group?: string): string {
    const id = deploymentId(now);
    this.sql.exec(
      "INSERT INTO deployments (id, app_id, digest, version, schema_version, status, created_at, expected_active, restored_before, group_id) VALUES (?, ?, ?, ?, ?, 'migrating', ?, ?, ?, ?)",
      id, input.appId, input.digest, input.version, input.schemaVersion, now, active, input.restoredBefore ?? null, group ?? null,
    );
    this.sql.exec("INSERT INTO apps (app_id, active, created_at) VALUES (?, NULL, ?) ON CONFLICT (app_id) DO NOTHING", input.appId, now);
    return id;
  }

  /**
   * Switch every app of a group in one transaction, each a compare-and-swap against the pointer it
   * saw at beginGroup; when one does not match, none switches and the group fails.
   */
  activateGroup(id: string, checks: Record<string, DeploymentCheck>): Result<DeploymentGroup> {
    return this.ctx.storage.transactionSync((): Result<DeploymentGroup> => {
      const group = this.sql.exec<Row>("SELECT * FROM deployment_groups WHERE id = ?", id).toArray()[0];
      if (!group || group.status !== "running") return err("E_CONFLICT", "the group is not waiting to be activated", { group: id });
      const rows = this.sql.exec<Row>("SELECT * FROM deployments WHERE group_id = ?", id).toArray();
      for (const row of rows) {
        const appId = row.app_id as string;
        if (row.status !== "migrating" && row.status !== "checking") {
          return this.failGroupIn(id, { code: "E_CONFLICT", message: "a deployment of the group is not waiting to be activated", appId });
        }
        const active = this.activeId(appId);
        if (active !== ((row.expected_active as string | null) ?? null)) {
          return this.failGroupIn(id, { code: "E_CONFLICT", message: "the active deployment of " + appId + " changed while the group was migrating", appId, detail: { active } });
        }
      }
      for (const row of rows) {
        const check = checks[row.id as string];
        if (check) this.sql.exec("UPDATE deployments SET check_result = ? WHERE id = ?", JSON.stringify(check), row.id);
        this.switchTo(row.app_id as string, row.id as string);
      }
      this.sql.exec("UPDATE deployment_groups SET status = 'active', activated_at = ? WHERE id = ?", Date.now(), id);
      return ok(this.group(id)!);
    });
  }

  /** A group failed (error.appId: the app whose step failed): every deployment of it still in progress fails, and nothing switches. */
  failGroup(id: string, error: GroupError, check?: { deployment: string; check: DeploymentCheck }): DeploymentGroup | null {
    return this.ctx.storage.transactionSync(() => {
      if (check) this.sql.exec("UPDATE deployments SET check_result = ? WHERE id = ?", JSON.stringify(check.check), check.deployment);
      this.failGroupIn(id, error);
      return this.group(id);
    });
  }

  private failGroupIn(id: string, error: GroupError): Result<never> {
    for (const row of this.sql.exec<Row>("SELECT id, app_id FROM deployments WHERE group_id = ?", id).toArray()) {
      const own = row.app_id === error.appId;
      const e = own ? { code: error.code, message: error.message, ...(error.detail ? { detail: error.detail } : {}) } : { code: error.code, message: "another app of the group failed: " + error.appId, detail: { group: id, appId: error.appId } };
      this.fail(row.app_id as string, row.id as string, e);
    }
    this.sql.exec("UPDATE deployment_groups SET status = 'failed', error = ? WHERE id = ? AND status = 'running'", JSON.stringify(error), id);
    return err(error.code as ErrorCode, error.message, { group: id, ...(error.appId ? { appId: error.appId } : {}), ...error.detail });
  }

  group(id: string): DeploymentGroup | null {
    const row = this.sql.exec<Row>("SELECT * FROM deployment_groups WHERE id = ?", id).toArray()[0];
    return row ? this.toGroup(row) : null;
  }

  groups(limit = 50): { items: DeploymentGroup[] } {
    return { items: this.sql.exec<Row>("SELECT * FROM deployment_groups ORDER BY created_at DESC, id DESC LIMIT ?", limit).toArray().map((r) => this.toGroup(r)) };
  }

  private toGroup(row: Row): DeploymentGroup {
    const items = (JSON.parse(row.items as string) as { appId: string; digest: string; deployment: string }[]).map((i) => ({
      ...i,
      status: ((this.sql.exec<Row>("SELECT status FROM deployments WHERE id = ?", i.deployment).toArray()[0]?.status as DeploymentStatus | undefined) ?? "failed") as DeploymentStatus,
    }));
    let status = row.status as DeploymentGroupStatus;
    // A group whose worker went away is over once its deployments are abandoned (or would be).
    if (status === "running" && (items.some((i) => i.status === "failed") || (row.created_at as number) <= Date.now() - STALE_DEPLOYMENT_MS)) status = "failed";
    const g: DeploymentGroup = { id: row.id as string, status, createdAt: row.created_at as number, items };
    if (row.activated_at != null) g.activatedAt = row.activated_at as number;
    if (row.error != null) g.error = JSON.parse(row.error as string) as NonNullable<DeploymentGroup["error"]>;
    else if (status === "failed") g.error = { code: "E_INTERNAL", message: "the group did not finish and was abandoned" };
    if (row.rollback_of != null) g.rollbackOf = row.rollback_of as string;
    return g;
  }

  /** The migrations ran: the database is at the deployment's schema from now on, whatever happens next. */
  migrated(appId: string, id: string): void {
    this.sql.exec("UPDATE deployments SET status = 'checking', migrated_at = ? WHERE app_id = ? AND id = ? AND status = 'migrating'", Date.now(), appId, id);
  }

  /** The active deployment before this one began (null: none). */
  previous(appId: string, id: string): Deployment | null {
    const before = this.sql.exec<Row>("SELECT expected_active FROM deployments WHERE app_id = ? AND id = ?", appId, id).toArray()[0]?.expected_active as string | null | undefined;
    return before ? this.deployment(appId, before) : null;
  }

  /** The manifest of a stored package. */
  manifest(digest: string): RootstockManifest | null {
    return this.hasPackage(digest)?.manifest ?? null;
  }

  // ---- point-in-time restore ----

  /** shard: a KV namespace's shard; -1 stands for its base, and for SQL. */
  setBookmarks(id: string, points: { type: string; binding: string; shard?: number; bookmark: string }[]): void {
    this.ctx.storage.transactionSync(() => {
      for (const p of points) this.sql.exec("INSERT OR REPLACE INTO bookmarks VALUES (?, ?, ?, ?, ?)", id, p.type, p.binding, p.shard ?? -1, p.bookmark);
    });
  }

  /** The bookmarks taken when a deployment began, before its migrations. */
  bookmarks(id: string): { type: "sql" | "kv"; binding: string; shard?: number; bookmark: string }[] {
    return this.sql
      .exec<Row>("SELECT type, binding, shard, bookmark FROM bookmarks WHERE deployment_id = ? ORDER BY type, binding, shard", id)
      .toArray()
      .map((r) => ({ type: r.type as "sql" | "kv", binding: r.binding as string, ...((r.shard as number) >= 0 ? { shard: r.shard as number } : {}), bookmark: r.bookmark as string }));
  }

  /** The app's databases were restored to the moment `time`: their schema is what it was then. */
  markRestored(appId: string, time: number): void {
    const version = this.schemaHighWater(appId, time);
    this.sql.exec(
      "INSERT INTO lifecycle (app_id, restored_at, restored_version) VALUES (?, ?, ?) ON CONFLICT (app_id) DO UPDATE SET restored_at = excluded.restored_at, restored_version = excluded.restored_version",
      appId,
      Date.now(),
      version,
    );
  }

  /** Switch the active pointer to a migrated deployment: a compare-and-swap against the pointer seen at begin. */
  activate(appId: string, id: string, check?: DeploymentCheck): Result<Deployment> {
    return this.ctx.storage.transactionSync((): Result<Deployment> => {
      const row = this.sql.exec<Row>("SELECT * FROM deployments WHERE app_id = ? AND id = ?", appId, id).toArray()[0];
      if (!row || (row.status !== "migrating" && row.status !== "checking")) return err("E_CONFLICT", "the deployment is not waiting to be activated", { deployment: id });
      const cas = this.expected(row);
      if (!cas.ok) return cas;
      if (check) this.sql.exec("UPDATE deployments SET check_result = ? WHERE id = ?", JSON.stringify(check), id);
      this.switchTo(appId, id);
      return ok(this.deployment(appId, id)!);
    });
  }

  /** Start the canary of a checked deployment: it serves options.percent of the requests until it ends. */
  startCanary(tenantId: string, appId: string, id: string, options: Required<CanaryOptions>, check: DeploymentCheck): Result<Deployment> {
    return this.thenSchedule((): Result<Deployment> => {
      const row = this.sql.exec<Row>("SELECT * FROM deployments WHERE app_id = ? AND id = ?", appId, id).toArray()[0];
      if (!row || row.status !== "checking") return err("E_CONFLICT", "the deployment is not waiting to be activated", { deployment: id });
      const cas = this.expected(row);
      if (!cas.ok) return cas;
      if (this.activeId(appId) === null) {
        this.fail(appId, id, { code: "E_CONFLICT", message: "a canary needs an active deployment to run next to" });
        return err("E_CONFLICT", "a canary needs an active deployment to run next to; deploy without canary first");
      }
      const now = Date.now();
      const state: CanaryState = { ...options, startedAt: now, deadlineAt: now + options.durationMinutes * 60_000, served: 0, failed: 0 };
      this.sql.exec("UPDATE deployments SET status = 'canary', check_result = ?, canary = ? WHERE id = ?", JSON.stringify(check), JSON.stringify(state), id);
      // The alarm that decides canaries at their deadline runs without a request, so it needs to know its tenant.
      this.sql.exec("INSERT INTO meta (key, value) VALUES ('tenant', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", tenantId);
      return ok(this.deployment(appId, id)!);
    });
  }

  /**
   * One request the canary served, failed or not. Ends the canary once its numbers decide it:
   * failed as soon as more than maxErrorRate of its requests can no longer be avoided, promoted
   * after requests with at most that share failed. Null while it runs (or when it already ended).
   */
  canaryOutcome(appId: string, id: string, failed: boolean): CanaryEnd | null {
    return this.thenSchedule((): CanaryEnd | null => {
      const row = this.sql.exec<Row>("SELECT * FROM deployments WHERE app_id = ? AND id = ? AND status = 'canary'", appId, id).toArray()[0];
      if (!row) return null;
      const state = canaryOf(row);
      state.served++;
      if (failed) state.failed++;
      if (state.failed > state.maxErrorRate * state.requests) return this.endCanary(row, state, "failed", { kind: "platform" });
      if (state.served >= state.requests) return this.endCanary(row, state, "promoted", { kind: "platform" });
      this.sql.exec("UPDATE deployments SET canary = ? WHERE id = ?", JSON.stringify(state), id);
      return null;
    });
  }

  /** An admin ends the running canary: promote it now, or abort it. The gateway audits the request. */
  decideCanary(appId: string, action: "promote" | "abort"): Result<CanaryEnd> {
    return this.thenSchedule((): Result<CanaryEnd> => {
      const row = this.sql.exec<Row>("SELECT * FROM deployments WHERE app_id = ? AND status = 'canary'", appId).toArray()[0];
      if (!row) return err("E_CONFLICT", "no canary of this app is running", { appId });
      return ok(this.endCanary(row, canaryOf(row), action === "promote" ? "promoted" : "aborted"));
    });
  }

  /** Canaries past their deadline: decided on what they served by then (none failed too often: promoted). */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const ended: CanaryEnd[] = this.thenSchedule(() =>
      this.sql
        .exec<Row>("SELECT * FROM deployments WHERE status = 'canary'")
        .toArray()
        .filter((row) => canaryOf(row).deadlineAt <= now)
        .map((row) => {
          const s = canaryOf(row);
          return this.endCanary(row, s, s.failed > s.maxErrorRate * Math.max(s.served, 1) ? "failed" : "promoted", { kind: "platform" });
        }),
    );
    const tenantId = this.sql.exec<Row>("SELECT value FROM meta WHERE key = 'tenant'").toArray()[0]?.value as string | undefined;
    if (!tenantId) return;
    this.sql.exec("DELETE FROM meta WHERE key = 'wake_at'");
    try {
      await this.lifecycleAlarm(tenantId);
    } finally {
      this.reschedule();
    }
    if (this.meta("tenant") === undefined) return; // the tenant's registry was just deleted
    const infra = createInfra(this.env);
    for (const end of ended) {
      if (end.outcome !== "promoted") continue;
      try {
        await infra.activate(tenantId, end.deployment.appId, end.manifest);
      } catch (e) {
        console.error(JSON.stringify({ rootstock: "error", tenantId, appId: end.deployment.appId, message: "could not activate the promoted canary's schedules and queues", cause: String(e) }));
      }
    }
  }

  fail(appId: string, id: string, error: { code: string; message: string; detail?: Record<string, unknown> }, check?: DeploymentCheck): void {
    this.sql.exec(
      "UPDATE deployments SET status = 'failed', error = ?, check_result = coalesce(?, check_result) WHERE app_id = ? AND id = ? AND status IN ('pending', 'migrating', 'checking', 'activating')",
      JSON.stringify(error), check ? JSON.stringify(check) : null, appId, id,
    );
  }

  /**
   * Uninstall: no active deployment any more; history and packages stay. The data is purged at
   * purgeAt (null: kept until DELETE /data).
   */
  uninstall(appId: string, tenantId: string, purgeAt: number | null): boolean {
    this.remember(tenantId);
    return this.thenSchedule(() => {
      const canary = this.sql.exec<Row>("SELECT * FROM deployments WHERE app_id = ? AND status = 'canary'", appId).toArray()[0];
      if (canary) this.endCanary(canary, canaryOf(canary), "aborted");
      const active = this.activeId(appId);
      if (active) this.sql.exec("UPDATE deployments SET status = 'superseded' WHERE id = ?", active);
      const known = this.known(appId);
      this.sql.exec("UPDATE apps SET active = NULL WHERE app_id = ?", appId);
      this.clearBreaker(appId);
      if (known) {
        this.sql.exec("INSERT INTO lifecycle (app_id, purge_at) VALUES (?, ?) ON CONFLICT (app_id) DO UPDATE SET purge_at = excluded.purge_at", appId, purgeAt);
      }
      return known;
    });
  }

  // ---- data lifecycle ----

  dataStatus(appId: string): Result<AppDataStatus> {
    if (!this.known(appId)) return err("E_NOT_FOUND", "no such app", { appId });
    const row = this.sql.exec<Row>("SELECT * FROM lifecycle WHERE app_id = ?", appId).toArray()[0];
    const status: AppDataStatus = { appId, installed: this.activeId(appId) !== null, purging: this.purging(appId, Date.now()) };
    if (row?.purge_at != null && !status.installed) status.purgeAt = row.purge_at as number;
    if (row?.purged_at != null) status.purgedAt = row.purged_at as number;
    return ok(status);
  }

  /**
   * Purge the data of an app that has no active deployment: every own resource any of its
   * deployments declared, and its state object. Deployments of the app are refused meanwhile.
   */
  async purgeData(appId: string, tenantId: string): Promise<Result<AppDataPurge>> {
    this.remember(tenantId);
    const started = this.ctx.storage.transactionSync((): Result<OwnResource[]> => {
      const now = Date.now();
      if (!this.known(appId)) return err("E_NOT_FOUND", "no such app", { appId });
      if (this.activeId(appId) !== null) return err("E_CONFLICT", "the app is installed; uninstall it before purging its data");
      const busy = this.sql
        .exec<Row>("SELECT id FROM deployments WHERE app_id = ? AND status IN ('pending', 'migrating', 'checking', 'activating') AND created_at > ?", appId, now - STALE_DEPLOYMENT_MS)
        .toArray()[0];
      if (busy) return err("E_CONFLICT", "a deployment of this app is in progress", { deployment: busy.id });
      if (this.purging(appId, now)) return err("E_CONFLICT", "the app's data is already being purged");
      if (this.importing(appId, now)) return err("E_CONFLICT", "the app's data is being imported");
      this.sql.exec("INSERT INTO lifecycle (app_id, purging_since) VALUES (?, ?) ON CONFLICT (app_id) DO UPDATE SET purging_since = excluded.purging_since", appId, now);
      return ok(this.ownResources(appId));
    });
    if (!started.ok) return started;
    try {
      await createInfra(this.env).purge(tenantId, appId, started.value);
    } catch (e) {
      this.sql.exec("UPDATE lifecycle SET purging_since = NULL WHERE app_id = ?", appId);
      const error = e instanceof RootstockError ? e : new RootstockError("E_INTERNAL", e instanceof Error ? e.message : String(e));
      return err(error.code, error.message, error.detail);
    }
    const purgedAt = Date.now();
    this.sql.exec("UPDATE lifecycle SET purging_since = NULL, purge_at = NULL, purged_at = ? WHERE app_id = ?", purgedAt, appId);
    return ok({ appId, purgedAt, resources: started.value });
  }

  // ---- import ----

  /**
   * Start an import into an app without an active deployment: purge whatever data it has (the
   * resources any of its deployments or imports declared, and the imported ones), then hold off
   * deployments and purges until finishImport, or until no import request came for a while.
   */
  async beginImport(appId: string, tenantId: string, resources: OwnResource[]): Promise<Result<OwnResource[]>> {
    this.remember(tenantId);
    const started = this.ctx.storage.transactionSync((): Result<OwnResource[]> => {
      const now = Date.now();
      if (this.meta("deleting") !== undefined) return err("E_CONFLICT", "the tenant is being deleted");
      if (this.activeId(appId) !== null) return err("E_CONFLICT", "the app is installed; uninstall it before importing data into it");
      const busy = this.sql
        .exec<Row>("SELECT id FROM deployments WHERE app_id = ? AND status IN ('pending', 'migrating', 'checking', 'activating') AND created_at > ?", appId, now - STALE_DEPLOYMENT_MS)
        .toArray()[0];
      if (busy) return err("E_CONFLICT", "a deployment of this app is in progress", { deployment: busy.id });
      if (this.purging(appId, now)) return err("E_CONFLICT", "the app's data is being purged");
      if (this.importing(appId, now)) return err("E_CONFLICT", "another import into this app is in progress");
      this.sql.exec("INSERT OR REPLACE INTO imports VALUES (?, ?)", appId, now);
      // The app is known from now on, so its data is purged like a deployed app's.
      this.sql.exec("INSERT INTO apps (app_id, active, created_at) VALUES (?, NULL, ?) ON CONFLICT (app_id) DO NOTHING", appId, now);
      const all = new Map(this.ownResources(appId).map((r) => [r.type + ":" + r.binding, r]));
      for (const r of resources) {
        all.set(r.type + ":" + r.binding, r);
        this.sql.exec("INSERT OR IGNORE INTO imported_resources VALUES (?, ?, ?)", appId, r.type, r.binding);
      }
      return ok([...all.values()]);
    });
    if (!started.ok) return started;
    try {
      await createInfra(this.env).purge(tenantId, appId, started.value);
    } catch (e) {
      this.sql.exec("DELETE FROM imports WHERE app_id = ?", appId);
      const error = e instanceof RootstockError ? e : new RootstockError("E_INTERNAL", e instanceof Error ? e.message : String(e));
      return err(error.code, error.message, error.detail);
    }
    // The databases start over: the schema high water counts from the next activation.
    this.sql.exec("INSERT INTO lifecycle (app_id, purged_at) VALUES (?, ?) ON CONFLICT (app_id) DO UPDATE SET purged_at = excluded.purged_at, purge_at = NULL", appId, Date.now());
    return ok(resources);
  }

  /** An import request: the import must be in progress; it is kept alive. Resolves to the resources it may write. */
  touchImport(appId: string): Result<OwnResource[]> {
    const now = Date.now();
    if (!this.importing(appId, now)) return err("E_CONFLICT", "no import into this app is in progress; start one with POST /v1/apps/{appId}/import");
    this.sql.exec("UPDATE imports SET touched_at = ? WHERE app_id = ?", now, appId);
    return ok(this.importedResources(appId));
  }

  finishImport(appId: string): Result<void> {
    if (!this.importing(appId, Date.now())) return err("E_CONFLICT", "no import into this app is in progress");
    this.sql.exec("DELETE FROM imports WHERE app_id = ?", appId);
    return ok(undefined);
  }

  /** The apps with an active deployment. */
  installed(): string[] {
    return this.sql.exec<Row>("SELECT app_id FROM apps WHERE active IS NOT NULL ORDER BY app_id").toArray().map((r) => r.app_id as string);
  }

  /**
   * The tenant was deleted: uninstall every app now; the alarm then purges each app's data and the
   * tenant's shared resources, and finally empties the registry. Deployments are refused meanwhile.
   */
  async deleteTenant(tenantId: string): Promise<void> {
    this.remember(tenantId);
    this.ctx.storage.transactionSync(() => {
      if (this.meta("deleting") === undefined) this.setMeta("deleting", String(Date.now()));
      this.sql.exec("UPDATE deployments SET status = 'superseded' WHERE id IN (SELECT active FROM apps WHERE active IS NOT NULL)");
      this.sql.exec("UPDATE apps SET active = NULL");
    });
    this.wakeAt(Date.now());
  }

  /** The alarm's part for the data lifecycle: the tenant's deletion, or the purges that are due. */
  private async lifecycleAlarm(tenantId: string): Promise<void> {
    const deleting = this.meta("deleting");
    if (deleting !== undefined) return this.continueDeletion(tenantId, Number(deleting));
    const now = Date.now();
    const due = this.sql
      .exec<Row>("SELECT l.app_id FROM lifecycle l JOIN apps a ON a.app_id = l.app_id WHERE l.purge_at <= ? AND a.active IS NULL", now)
      .toArray()
      .map((r) => r.app_id as string);
    for (const appId of due) {
      const result = await this.purgeData(appId, tenantId);
      if (!result.ok) this.sql.exec("UPDATE lifecycle SET purge_at = ? WHERE app_id = ? AND purge_at IS NOT NULL", Date.now() + PURGE_RETRY_MS, appId);
      else this.appendAudit({ occurredAt: result.value.purgedAt, action: "data.purge", actor: { kind: "platform" }, appId, detail: { reason: "retention" } });
    }
  }

  private async continueDeletion(tenantId: string, since: number): Promise<void> {
    const pending = this.sql
      .exec<Row>("SELECT a.app_id FROM apps a LEFT JOIN lifecycle l ON l.app_id = a.app_id WHERE l.purged_at IS NULL OR l.purged_at < ? ORDER BY a.app_id LIMIT ?", since, DELETE_BATCH)
      .toArray()
      .map((r) => r.app_id as string);
    let failed = false;
    for (const appId of pending) failed = !(await this.purgeData(appId, tenantId)).ok || failed;
    if (pending.length > 0) {
      this.wakeAt(Date.now() + (failed ? PURGE_RETRY_MS : 0));
      return;
    }
    const infra = createInfra(this.env);
    try {
      for (const r of this.sharedResources()) await infra.purgeShared(tenantId, r.type, r.name);
    } catch {
      this.wakeAt(Date.now() + PURGE_RETRY_MS);
      return;
    }
    // The tenant's audit log goes with the rest of its data; this line on the platform's console is the operator's record.
    console.log(JSON.stringify({ rootstock: "tenant-deleted", tenantId, since, at: Date.now() }));
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schema();
  }

  /** Every own resource the manifests of the app's deployments declared, and every resource imported into it. */
  ownResources(appId: string): OwnResource[] {
    const seen = new Map<string, OwnResource>(this.importedResources(appId).map((r) => [r.type + ":" + r.binding, r]));
    for (const row of this.sql.exec<Row>("SELECT DISTINCT p.manifest FROM deployments d JOIN packages p ON p.digest = d.digest WHERE d.app_id = ?", appId)) {
      const manifest = JSON.parse(row.manifest as string) as RootstockManifest;
      for (const [binding, r] of Object.entries(manifest.resources ?? {})) {
        if (("shared" in r && r.shared !== undefined) || (r.type === "sql" && r.readFrom !== undefined)) continue;
        seen.set(r.type + ":" + binding, { type: r.type, binding });
      }
    }
    return [...seen.values()].sort((a, b) => (a.type + ":" + a.binding < b.type + ":" + b.binding ? -1 : 1));
  }

  /** Every shared resource a stored package of the tenant declared. */
  private sharedResources(): { type: "kv" | "blob"; name: string }[] {
    const seen = new Map<string, { type: "kv" | "blob"; name: string }>();
    for (const row of this.sql.exec<Row>("SELECT manifest FROM packages")) {
      const manifest = JSON.parse(row.manifest as string) as RootstockManifest;
      for (const r of Object.values(manifest.resources ?? {})) {
        if ("shared" in r && r.shared !== undefined && (r.type === "kv" || r.type === "blob")) seen.set(r.type + ":" + r.shared, { type: r.type, name: r.shared });
      }
    }
    return [...seen.values()];
  }

  private importedResources(appId: string): OwnResource[] {
    return this.sql
      .exec<Row>("SELECT type, binding FROM imported_resources WHERE app_id = ? ORDER BY type, binding", appId)
      .toArray()
      .map((r) => ({ type: r.type as OwnResource["type"], binding: r.binding as string }));
  }

  /** An import is in progress while its requests keep coming. */
  private importing(appId: string, now: number): boolean {
    const touched = this.sql.exec<Row>("SELECT touched_at FROM imports WHERE app_id = ?", appId).toArray()[0]?.touched_at as number | undefined;
    return touched !== undefined && touched > now - STALE_PURGE_MS;
  }

  private purging(appId: string, now: number): boolean {
    const since = this.sql.exec<Row>("SELECT purging_since FROM lifecycle WHERE app_id = ?", appId).toArray()[0]?.purging_since as number | null | undefined;
    return since != null && since > now - STALE_PURGE_MS;
  }

  private meta(key: string): string | undefined {
    return this.sql.exec<Row>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value as string | undefined;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", key, value);
  }

  /** The registry is named by its tenant id, which the alarm needs; callers pass it. */
  private remember(tenantId: string): void {
    if (this.meta("tenant") === undefined) this.setMeta("tenant", tenantId);
  }

  /** Run the alarm again by \`time\` (work of the lifecycle that is not in the tables: batches of a deletion, retries). */
  private wakeAt(time: number): void {
    const current = Number(this.meta("wake_at") ?? Infinity);
    if (time < current) this.setMeta("wake_at", String(time));
    this.reschedule();
  }

  // ---- circuit breaker ----

  /**
   * Record a strike against the active deployment. A running app is suspended when its group reaches the policy's
   * threshold; a suspended one is suspended again, a level up, when the strike comes from one of its probes (or is a
   * restart while probes run). Resolves to the app's state afterwards and the change, if any; null when the strike
   * was ignored (no active deployment, or another one is active now).
   */
  strike(appId: string, input: StrikeInput, policy: BreakerPolicy, now = Date.now()): { state: AppSuspension; change?: BreakerChange } | null {
    return this.ctx.storage.transactionSync(() => {
      if (this.activeId(appId) !== input.deployment) return null;
      this.sql.exec(
        "INSERT INTO strikes (app_id, at, kind, deployment, request_id, cause, caller) VALUES (?, ?, ?, ?, ?, ?, ?)",
        appId, now, input.kind, input.deployment, input.requestId ?? null, input.cause?.slice(0, 500) ?? null, input.caller ?? null,
      );
      const restart = input.kind === "restart";
      this.sql.exec("DELETE FROM strikes WHERE app_id = ? AND at <= ?", appId, now - Math.max(policy.windowMs, policy.restartWindowMs));
      const row = this.suspensionRow(appId);
      let change: BreakerChange | undefined;
      if (row) {
        const leases = this.leases(row, now);
        const probe = input.requestId !== undefined && leases.some((l) => l.id === input.requestId);
        if (probe || (restart && leases.length > 0)) {
          const level = (row.level as number) + 1;
          const reason = { kind: input.kind, strikes: 1, windowMs: 0, probe: true };
          this.sql.exec("UPDATE suspensions SET since = ?, reason = ?, level = ?, passed = 0, leases = '[]' WHERE app_id = ?", now, JSON.stringify(reason), level, appId);
          change = this.suspendedChange(appId, input, { level, ...reason }, policy, now);
        }
      } else {
        const threshold = restart ? policy.restarts : policy.strikes;
        const windowMs = restart ? policy.restartWindowMs : policy.windowMs;
        if (threshold > 0) {
          // Each caller counts at most perCaller times; strikes without one (events, restarts) count each.
          const cap = policy.perCaller > 0 ? policy.perCaller : Number.MAX_SAFE_INTEGER;
          const count = this.sql
            .exec<Row>(
              `SELECT COALESCE(SUM(MIN(n, ?)), 0) AS n FROM (SELECT COUNT(*) AS n FROM strikes WHERE app_id = ? AND at > ? AND kind ${restart ? "=" : "<>"} 'restart' GROUP BY COALESCE(caller, 'strike:' || rowid))`,
              cap, appId, now - windowMs,
            )
            .one().n as number;
          if (count >= threshold) {
            const reason = { kind: input.kind, strikes: count, windowMs };
            this.sql.exec("INSERT INTO suspensions (app_id, deployment, since, reason, level, passed, leases) VALUES (?, ?, ?, ?, 1, 0, '[]')", appId, input.deployment, now, JSON.stringify(reason));
            change = this.suspendedChange(appId, input, { level: 1, ...reason }, policy, now);
          }
        }
      }
      const state = this.suspension(appId, policy, now);
      return change ? { state, change } : { state };
    });
  }

  private suspendedChange(appId: string, input: StrikeInput, detail: Record<string, unknown>, policy: BreakerPolicy, now: number): BreakerChange {
    const entry: NewAuditEntry = { occurredAt: now, action: "app.suspend", actor: { kind: "platform" }, appId, detail: { deployment: input.deployment, ...detail } };
    if (input.requestId) entry.requestId = input.requestId;
    this.appendAudit(entry);
    return { type: "app.suspended", appId, deployment: input.deployment, suspension: this.suspended(appId, policy, now)!, at: now };
  }

  /**
   * Whether an invocation of a suspended app may run now, as a probe (requestId names it). Yes once the cooldown is
   * over, while fewer than the policy's probes passed or run; a probe holds its place until it ends (probeDone) or
   * leaseMs pass. An app that is no longer suspended runs.
   */
  probe(appId: string, deployment: string, requestId: string, leaseMs: number, policy: BreakerPolicy, now = Date.now()): ProbeTicket {
    return this.ctx.storage.transactionSync((): ProbeTicket => {
      const row = this.suspensionRow(appId);
      if (!row) return { allowed: true };
      const suspension = this.toSuspension(row, policy, now);
      if (row.deployment !== deployment || suspension.retryAt === null || now < suspension.retryAt) return { allowed: false, suspension };
      const leases = this.leases(row, now);
      if ((row.passed as number) + leases.length >= policy.probes) return { allowed: false, suspension };
      leases.push({ id: requestId, exp: now + leaseMs });
      this.sql.exec("UPDATE suspensions SET leases = ? WHERE app_id = ?", JSON.stringify(leases), appId);
      return { allowed: true, probe: true };
    });
  }

  /**
   * A probe ended. passed: without a strike (a failed one was struck already). When the policy's probes have passed,
   * the app is resumed and its strikes forgotten. Resolves to the change, if any.
   */
  probeDone(appId: string, requestId: string, passed: boolean, policy: BreakerPolicy, now = Date.now()): BreakerChange | null {
    return this.ctx.storage.transactionSync((): BreakerChange | null => {
      const row = this.suspensionRow(appId);
      if (!row) return null;
      const before = this.leases(row, now);
      const leases = before.filter((l) => l.id !== requestId);
      if (leases.length === before.length) return null;
      const count = (row.passed as number) + (passed ? 1 : 0);
      if (count < policy.probes) {
        this.sql.exec("UPDATE suspensions SET passed = ?, leases = ? WHERE app_id = ?", count, JSON.stringify(leases), appId);
        return null;
      }
      this.clearBreaker(appId);
      this.appendAudit({ occurredAt: now, action: "app.resume", actor: { kind: "platform" }, appId, detail: { deployment: row.deployment, level: row.level, probes: count } });
      return { type: "app.resumed", appId, deployment: row.deployment as string, at: now };
    });
  }

  /** The breaker's state of an app: its suspension, and the strikes inside the policy's windows. */
  suspension(appId: string, policy: BreakerPolicy, now = Date.now()): AppSuspension {
    const since = now - Math.max(policy.windowMs, policy.restartWindowMs);
    const strikes = this.sql
      .exec<Row>("SELECT * FROM strikes WHERE app_id = ? AND at > ? ORDER BY at, rowid", appId, since)
      .toArray()
      .map(toStrike);
    return { appId, suspended: this.suspended(appId, policy, now) ?? null, strikes };
  }

  /** Resume a suspended app and forget its strikes. Resolves to whether it was suspended. */
  resume(appId: string): boolean {
    return this.ctx.storage.transactionSync(() => {
      const was = this.suspensionRow(appId) !== undefined;
      this.clearBreaker(appId);
      return was;
    });
  }

  private suspensionRow(appId: string): Row | undefined {
    return this.sql.exec<Row>("SELECT * FROM suspensions WHERE app_id = ?", appId).toArray()[0];
  }

  /** The probes running: their leases, without the expired ones. */
  private leases(row: Row, now: number): { id: string; exp: number }[] {
    return (JSON.parse((row.leases as string | null) ?? "[]") as { id: string; exp: number }[]).filter((l) => l.exp > now);
  }

  private toSuspension(row: Row, policy: BreakerPolicy, now: number): Suspension {
    const level = (row.level as number | null) ?? 1;
    const cooldown = policy.probes > 0 ? cooldownMs(policy, level) : undefined;
    return {
      suspendedAt: row.since as number,
      deployment: row.deployment as string,
      reason: JSON.parse(row.reason as string) as Suspension["reason"],
      level,
      retryAt: cooldown === undefined ? null : (row.since as number) + cooldown,
      probes: { passed: (row.passed as number | null) ?? 0, needed: policy.probes, running: this.leases(row, now).length },
    };
  }

  private suspended(appId: string, policy: BreakerPolicy, now = Date.now()): Suspension | undefined {
    const row = this.suspensionRow(appId);
    return row ? this.toSuspension(row, policy, now) : undefined;
  }

  private clearBreaker(appId: string): void {
    this.sql.exec("DELETE FROM suspensions WHERE app_id = ?", appId);
    this.sql.exec("DELETE FROM strikes WHERE app_id = ?", appId);
  }

  /** The compare-and-swap of a deployment against the pointer it saw at begin; a mismatch fails it. */
  private expected(row: Row): Result<true> {
    const active = this.activeId(row.app_id as string);
    if (active === ((row.expected_active as string | null) ?? null)) return ok(true);
    const message = "the active deployment changed while migrating";
    this.fail(row.app_id as string, row.id as string, { code: "E_CONFLICT", message });
    return err("E_CONFLICT", message, { active });
  }

  private switchTo(appId: string, id: string): void {
    const active = this.activeId(appId);
    if (active) this.sql.exec("UPDATE deployments SET status = 'superseded' WHERE id = ?", active);
    this.sql.exec("UPDATE deployments SET status = 'active', activated_at = ? WHERE id = ?", Date.now(), id);
    this.sql.exec("UPDATE apps SET active = ? WHERE app_id = ?", id, appId);
    // A new deployment, or a rollback, starts with a clean record, and keeps the data.
    this.clearBreaker(appId);
    this.sql.exec("UPDATE lifecycle SET purge_at = NULL WHERE app_id = ?", appId);
  }

  /** End a canary (inside a transaction): promoted switches the pointer, the others fail it. Platform decisions are audited here. */
  private endCanary(row: Row, current: CanaryState, outcome: CanaryEnd["outcome"], actor?: AuditActor): CanaryEnd {
    const appId = row.app_id as string;
    const id = row.id as string;
    const now = Date.now();
    const state: CanaryState = { ...current, outcome, endedAt: now };
    this.sql.exec("UPDATE deployments SET canary = ? WHERE id = ?", JSON.stringify(state), id);
    if (outcome === "promoted") this.switchTo(appId, id);
    else {
      const message = outcome === "failed" ? state.failed + " of " + state.served + " canary requests failed (at most " + state.maxErrorRate * 100 + "% allowed)" : "the canary was aborted";
      this.sql.exec("UPDATE deployments SET status = 'failed', error = ? WHERE id = ?", JSON.stringify({ code: "E_CANARY_FAILED", message }), id);
    }
    if (actor) {
      this.appendAudit({
        occurredAt: now,
        action: "canary.end",
        actor,
        appId,
        detail: { deployment: id, outcome, served: state.served, failed: state.failed },
      });
    }
    return { deployment: this.deployment(appId, id)!, manifest: this.manifestOf(row.digest as string), outcome };
  }

  /** A transaction that may start or end canaries; afterwards, the alarm is at the earliest deadline of those still running (none without any). */
  private thenSchedule<T>(fn: () => T): T {
    const out = this.ctx.storage.transactionSync(fn);
    this.reschedule();
    return out;
  }

  /**
   * The alarm at the earliest of: a running canary's deadline, a purge due for an uninstalled app,
   * and the lifecycle's own wake-up (wakeAt); none when there is nothing to do.
   */
  private reschedule(): void {
    const times = this.sql
      .exec<Row>("SELECT canary FROM deployments WHERE status = 'canary'")
      .toArray()
      .map((r) => canaryOf(r).deadlineAt);
    const purge = this.sql.exec<Row>("SELECT min(l.purge_at) AS t FROM lifecycle l JOIN apps a ON a.app_id = l.app_id WHERE a.active IS NULL").one().t as number | null;
    if (purge !== null) times.push(purge);
    const wake = this.meta("wake_at");
    if (wake !== undefined) times.push(Number(wake));
    if (times.length) void this.ctx.storage.setAlarm(Math.min(...times));
    else void this.ctx.storage.deleteAlarm();
  }

  private manifestOf(digest: string): RootstockManifest {
    return JSON.parse(this.sql.exec<Row>("SELECT manifest FROM packages WHERE digest = ?", digest).one().manifest as string) as RootstockManifest;
  }

  private activeId(appId: string): string | null {
    return (this.sql.exec<Row>("SELECT active FROM apps WHERE app_id = ?", appId).toArray()[0]?.active as string | null | undefined) ?? null;
  }
}

function toPackage(row: Row): StoredPackage {
  const pkg: StoredPackage = { digest: row.digest as string, manifest: JSON.parse(row.manifest as string) as RootstockManifest, size: row.size as number, createdAt: row.created_at as number };
  if (row.catalog) pkg.catalog = true;
  return pkg;
}

function canaryOf(row: Row): CanaryState {
  return withLegacyCanary(JSON.parse(row.canary as string) as CanaryState);
}

function toStrike(row: Row): Strike {
  const s: Strike = { kind: row.kind as StrikeKind, occurredAt: row.at as number, deployment: row.deployment as string };
  if (row.request_id != null) s.requestId = row.request_id as string;
  if (row.cause != null) s.cause = row.cause as string;
  if (row.caller != null) s.caller = row.caller as string;
  return s;
}

function toDeployment(row: Row): Deployment {
  const d: Deployment = {
    id: row.id as string,
    appId: row.app_id as string,
    digest: row.digest as string,
    version: row.version as string,
    schemaVersion: row.schema_version as number,
    status: row.status as DeploymentStatus,
    createdAt: row.created_at as number,
  };
  if (row.activated_at != null) d.activatedAt = row.activated_at as number;
  if (row.error != null) {
    const error = JSON.parse(row.error as string) as NonNullable<Deployment["error"]>;
    d.error = { ...error, code: currentCode(error.code) };
  }
  if (row.check_result != null) d.check = JSON.parse(row.check_result as string) as DeploymentCheck;
  if (row.canary != null) d.canary = canaryOf(row);
  if (row.restored_before != null) d.restoredBefore = row.restored_before as string;
  if (row.group_id != null) d.group = row.group_id as string;
  return d;
}

/** Time-ordered and unique, like deployment ids, with "g" in front. */
function groupId(now: number): string {
  return "g" + deploymentId(now).slice(1);
}

/** Time-ordered and unique: "d" + 9 base-36 digits of the time + 8 random base-36 digits. */
function deploymentId(now: number): string {
  const rand = crypto.getRandomValues(new Uint32Array(2));
  return "d" + now.toString(36).padStart(9, "0") + (rand[0]! % 36 ** 4).toString(36).padStart(4, "0") + (rand[1]! % 36 ** 4).toString(36).padStart(4, "0");
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}
