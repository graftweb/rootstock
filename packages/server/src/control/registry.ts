/*
 * The registry of one tenant: packages (by digest), apps, deployments and each app's active
 * pointer. One SQLite Durable Object per tenant, so every pointer switch is a local transaction:
 * the compare-and-swap the deployment state machine relies on.
 */
import { DurableObject } from "cloudflare:workers";
import type { AppSuspension, AuditEntry, AuditPage, Deployment, DeploymentStatus, ErrorCode, RootstockManifest, Strike, StrikeKind, Suspension, UsageAlertRule } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import type { BreakerPolicy } from "./breaker.js";

/** Audit entries kept per tenant, and for how long. */
export const AUDIT_MAX_ENTRIES = 100_000;
export const AUDIT_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;

export type NewAuditEntry = Omit<AuditEntry, "id">;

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
}

/** SQLite rows hold at most 2 MB; package files are stored in chunks of this size. */
const CHUNK = 1 << 20;
/** A deployment stuck in pending, migrating or activating this long no longer blocks the next one. */
export const STALE_DEPLOYMENT_MS = 15 * 60 * 1000;

export interface StoredPackage {
  digest: string;
  manifest: RootstockManifest;
  size: number;
  createdAt: number;
}

export interface BeginDeployment {
  appId: string;
  digest: string;
  version: string;
  schemaVersion: number;
  /** When set (null: no active deployment), begin fails with E_CONFLICT unless the active one is this. */
  expectedActive?: string | null;
}

export interface StrikeInput {
  kind: StrikeKind;
  /** The deployment that was active; a strike against another one is ignored. */
  deployment: string;
  requestId?: string;
  cause?: string;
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
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS packages (digest TEXT PRIMARY KEY, manifest TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS package_files (digest TEXT NOT NULL, path TEXT NOT NULL, chunk INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (digest, path, chunk));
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
      CREATE TABLE IF NOT EXISTS strikes (app_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, deployment TEXT NOT NULL, request_id TEXT, cause TEXT);
      CREATE INDEX IF NOT EXISTS strikes_app ON strikes (app_id, at);
      CREATE TABLE IF NOT EXISTS suspensions (app_id TEXT PRIMARY KEY, deployment TEXT NOT NULL, since INTEGER NOT NULL, reason TEXT NOT NULL);
    `);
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
    this.sql.exec("INSERT INTO audit (at, action, app_id, data) VALUES (?, ?, ?, ?)", entry.at, entry.action, entry.appId ?? null, JSON.stringify(entry));
    const last = this.sql.exec<{ seq: number }>("SELECT max(seq) AS seq FROM audit").one().seq;
    this.sql.exec("DELETE FROM audit WHERE seq <= ? OR at < ?", last - AUDIT_MAX_ENTRIES, Date.now() - AUDIT_RETENTION_MS);
  }

  audit(q: AuditQuery): AuditPage {
    const where: string[] = [];
    const args: SqlStorageValue[] = [];
    if (q.after !== undefined) where.push("seq > ?"), args.push(q.after);
    if (q.before !== undefined) where.push("seq < ?"), args.push(q.before);
    if (q.appId) where.push("app_id = ?"), args.push(q.appId);
    if (q.action) where.push("action = ?"), args.push(q.action);
    const order = q.after !== undefined ? "ASC" : "DESC";
    const rows = this.sql
      .exec<{ seq: number; data: string }>(`SELECT seq, data FROM audit ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seq ${order} LIMIT ?`, ...args, q.limit)
      .toArray();
    if (order === "DESC") rows.reverse();
    const items = rows.map((r) => ({ id: String(r.seq), ...(JSON.parse(r.data) as NewAuditEntry) }));
    const last = items.length ? items[items.length - 1]!.id : q.after !== undefined ? String(q.after) : this.sql.exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM audit").one().seq?.toString();
    return { items, ...(last ? { cursor: last } : {}) };
  }

  // ---- packages ----

  hasPackage(digest: string): StoredPackage | null {
    const row = this.sql.exec<Row>("SELECT * FROM packages WHERE digest = ?", digest).toArray()[0];
    return row ? toPackage(row) : null;
  }

  /** Idempotent: a digest already stored is left as it is. */
  putPackage(digest: string, manifest: RootstockManifest, files: [string, Uint8Array][]): StoredPackage {
    const existing = this.hasPackage(digest);
    if (existing) return existing;
    const size = files.reduce((n, [, data]) => n + data.byteLength, 0);
    const createdAt = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO packages (digest, manifest, size, created_at) VALUES (?, ?, ?, ?)", digest, JSON.stringify(manifest), size, createdAt);
      for (const [path, data] of files) {
        for (let i = 0, chunk = 0; i < data.byteLength || chunk === 0; i += CHUNK, chunk++) {
          this.sql.exec("INSERT INTO package_files (digest, path, chunk, data) VALUES (?, ?, ?, ?)", digest, path, chunk, data.slice(i, i + CHUNK));
        }
      }
    });
    return { digest, manifest, size, createdAt };
  }

  /** The files of a package whose paths pass the filter (all when no prefixes are given). */
  packageFiles(digest: string, prefixes?: string[]): Record<string, Uint8Array> {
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

  /** The active deployment of an app, its manifest, and its suspension if the circuit breaker took it offline. */
  active(appId: string): { deployment: Deployment; manifest: RootstockManifest; suspended?: Suspension } | null {
    const row = this.sql
      .exec<Row>("SELECT d.*, p.manifest FROM apps a JOIN deployments d ON d.id = a.active JOIN packages p ON p.digest = d.digest WHERE a.app_id = ?", appId)
      .toArray()[0];
    if (!row) return null;
    const out: { deployment: Deployment; manifest: RootstockManifest; suspended?: Suspension } = { deployment: toDeployment(row), manifest: JSON.parse(row.manifest as string) as RootstockManifest };
    const suspended = this.suspended(appId);
    if (suspended) out.suspended = suspended;
    return out;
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

  deployments(appId: string, limit = 50): { active: string | null; deployments: Deployment[] } {
    const active = (this.sql.exec<Row>("SELECT active FROM apps WHERE app_id = ?", appId).toArray()[0]?.active as string | null | undefined) ?? null;
    const deployments = this.sql
      .exec<Row>("SELECT * FROM deployments WHERE app_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", appId, limit)
      .toArray()
      .map(toDeployment);
    return { active, deployments };
  }

  /** The highest schema version of any deployment of the app that became active. */
  schemaHighWater(appId: string): number {
    const row = this.sql.exec<Row>("SELECT MAX(schema_version) AS v FROM deployments WHERE app_id = ? AND activated_at IS NOT NULL", appId).toArray()[0];
    return (row?.v as number | null) ?? 0;
  }

  /**
   * Start a deployment in status "migrating". Fails with E_CONFLICT while another deployment of
   * the app is in progress, or when expectedActive is given and is not the active deployment.
   */
  begin(input: BeginDeployment): Result<Deployment> {
    return this.ctx.storage.transactionSync((): Result<Deployment> => {
      const now = Date.now();
      const busy = this.sql
        .exec<Row>("SELECT id FROM deployments WHERE app_id = ? AND status IN ('pending', 'migrating', 'activating') AND created_at > ?", input.appId, now - STALE_DEPLOYMENT_MS)
        .toArray()[0];
      if (busy) return err("E_CONFLICT", "another deployment of this app is in progress", { deployment: busy.id });
      const active = this.activeId(input.appId);
      if (input.expectedActive !== undefined && input.expectedActive !== active) {
        return err("E_CONFLICT", "the active deployment is not the expected one", { active, expectedActive: input.expectedActive });
      }
      const id = deploymentId(now);
      this.sql.exec(
        "INSERT INTO deployments (id, app_id, digest, version, schema_version, status, created_at, expected_active) VALUES (?, ?, ?, ?, ?, 'migrating', ?, ?)",
        id, input.appId, input.digest, input.version, input.schemaVersion, now, active,
      );
      this.sql.exec("INSERT INTO apps (app_id, active, created_at) VALUES (?, NULL, ?) ON CONFLICT (app_id) DO NOTHING", input.appId, now);
      return ok(this.deployment(input.appId, id)!);
    });
  }

  /** Switch the active pointer to a migrated deployment: a compare-and-swap against the pointer seen at begin. */
  activate(appId: string, id: string): Result<Deployment> {
    return this.ctx.storage.transactionSync((): Result<Deployment> => {
      const row = this.sql.exec<Row>("SELECT * FROM deployments WHERE app_id = ? AND id = ?", appId, id).toArray()[0];
      if (!row || row.status !== "migrating") return err("E_CONFLICT", "the deployment is not waiting to be activated", { deployment: id });
      const active = this.activeId(appId);
      if (active !== ((row.expected_active as string | null) ?? null)) {
        const message = "the active deployment changed while migrating";
        this.fail(appId, id, { code: "E_CONFLICT", message });
        return err("E_CONFLICT", message, { active });
      }
      const now = Date.now();
      if (active) this.sql.exec("UPDATE deployments SET status = 'superseded' WHERE id = ?", active);
      this.sql.exec("UPDATE deployments SET status = 'active', activated_at = ? WHERE id = ?", now, id);
      this.sql.exec("UPDATE apps SET active = ? WHERE app_id = ?", id, appId);
      // A new deployment, or a rollback, starts with a clean record.
      this.clearBreaker(appId);
      return ok(this.deployment(appId, id)!);
    });
  }

  fail(appId: string, id: string, error: { code: string; message: string }): void {
    this.sql.exec("UPDATE deployments SET status = 'failed', error = ? WHERE app_id = ? AND id = ? AND status IN ('pending', 'migrating', 'activating')", JSON.stringify(error), appId, id);
  }

  /** Uninstall: no active deployment any more; history and packages stay. */
  uninstall(appId: string): boolean {
    return this.ctx.storage.transactionSync(() => {
      const active = this.activeId(appId);
      if (active) this.sql.exec("UPDATE deployments SET status = 'superseded' WHERE id = ?", active);
      const known = this.sql.exec<Row>("SELECT app_id FROM apps WHERE app_id = ?", appId).toArray().length > 0;
      this.sql.exec("UPDATE apps SET active = NULL WHERE app_id = ?", appId);
      this.clearBreaker(appId);
      return known;
    });
  }

  // ---- circuit breaker ----

  /**
   * Record a strike against the active deployment and suspend the app when its group reaches the
   * policy's threshold. Resolves to the app's state afterwards; null when the strike was ignored
   * (no active deployment, or another one is active now).
   */
  strike(appId: string, input: StrikeInput, policy: BreakerPolicy, now = Date.now()): AppSuspension | null {
    return this.ctx.storage.transactionSync((): AppSuspension | null => {
      if (this.activeId(appId) !== input.deployment) return null;
      this.sql.exec(
        "INSERT INTO strikes (app_id, at, kind, deployment, request_id, cause) VALUES (?, ?, ?, ?, ?, ?)",
        appId, now, input.kind, input.deployment, input.requestId ?? null, input.cause?.slice(0, 500) ?? null,
      );
      const restart = input.kind === "restart";
      const threshold = restart ? policy.restarts : policy.strikes;
      const windowMs = restart ? policy.restartWindowMs : policy.windowMs;
      this.sql.exec("DELETE FROM strikes WHERE app_id = ? AND at <= ?", appId, now - Math.max(policy.windowMs, policy.restartWindowMs));
      if (threshold > 0 && !this.suspended(appId)) {
        const count = this.sql
          .exec<Row>(`SELECT COUNT(*) AS n FROM strikes WHERE app_id = ? AND at > ? AND kind ${restart ? "=" : "<>"} 'restart'`, appId, now - windowMs)
          .one().n as number;
        if (count >= threshold) {
          const reason = { kind: input.kind, strikes: count, windowMs };
          this.sql.exec("INSERT INTO suspensions (app_id, deployment, since, reason) VALUES (?, ?, ?, ?)", appId, input.deployment, now, JSON.stringify(reason));
          const entry: NewAuditEntry = { at: now, action: "app.suspend", actor: { kind: "platform" }, appId, detail: { deployment: input.deployment, ...reason } };
          if (input.requestId) entry.requestId = input.requestId;
          this.appendAudit(entry);
        }
      }
      return this.suspension(appId, policy, now);
    });
  }

  /** The breaker's state of an app: its suspension, and the strikes inside the policy's windows. */
  suspension(appId: string, policy: BreakerPolicy, now = Date.now()): AppSuspension {
    const since = now - Math.max(policy.windowMs, policy.restartWindowMs);
    const strikes = this.sql
      .exec<Row>("SELECT * FROM strikes WHERE app_id = ? AND at > ? ORDER BY at, rowid", appId, since)
      .toArray()
      .map(toStrike);
    return { appId, suspended: this.suspended(appId) ?? null, strikes };
  }

  /** Resume a suspended app and forget its strikes. Resolves to whether it was suspended. */
  resume(appId: string): boolean {
    return this.ctx.storage.transactionSync(() => {
      const was = this.suspended(appId) !== undefined;
      this.clearBreaker(appId);
      return was;
    });
  }

  private suspended(appId: string): Suspension | undefined {
    const row = this.sql.exec<Row>("SELECT * FROM suspensions WHERE app_id = ?", appId).toArray()[0];
    if (!row) return undefined;
    return { since: row.since as number, deployment: row.deployment as string, reason: JSON.parse(row.reason as string) as Suspension["reason"] };
  }

  private clearBreaker(appId: string): void {
    this.sql.exec("DELETE FROM suspensions WHERE app_id = ?", appId);
    this.sql.exec("DELETE FROM strikes WHERE app_id = ?", appId);
  }

  private activeId(appId: string): string | null {
    return (this.sql.exec<Row>("SELECT active FROM apps WHERE app_id = ?", appId).toArray()[0]?.active as string | null | undefined) ?? null;
  }
}

function toPackage(row: Row): StoredPackage {
  return { digest: row.digest as string, manifest: JSON.parse(row.manifest as string) as RootstockManifest, size: row.size as number, createdAt: row.created_at as number };
}

function toStrike(row: Row): Strike {
  const s: Strike = { kind: row.kind as StrikeKind, at: row.at as number, deployment: row.deployment as string };
  if (row.request_id != null) s.requestId = row.request_id as string;
  if (row.cause != null) s.cause = row.cause as string;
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
  if (row.error != null) d.error = JSON.parse(row.error as string) as { code: string; message: string };
  return d;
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
