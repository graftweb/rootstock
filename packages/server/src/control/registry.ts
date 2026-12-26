/*
 * The registry of one tenant: packages (by digest), apps, deployments and each app's active
 * pointer. One SQLite Durable Object per tenant, so every pointer switch is a local transaction:
 * the compare-and-swap the deployment state machine relies on.
 */
import { DurableObject } from "cloudflare:workers";
import type {
  AppSuspension,
  AuditActor,
  AuditEntry,
  AuditPage,
  CanaryOptions,
  CanaryState,
  Deployment,
  DeploymentCheck,
  DeploymentStatus,
  ErrorCode,
  RootstockManifest,
  Strike,
  StrikeKind,
  Suspension,
  UsageAlertRule,
} from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { createInfra } from "../infra/index.js";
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
/** A deployment stuck in pending, migrating, checking or activating this long no longer blocks the next one (a canary blocks until it ends). */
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
  suspended?: Suspension;
  canary?: CanaryRoute;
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
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    // Columns added after the table first shipped.
    const columns = new Set(this.sql.exec<{ name: string }>("PRAGMA table_info(deployments)").toArray().map((c) => c.name));
    for (const [name, type] of [["migrated_at", "INTEGER"], ["check_result", "TEXT"], ["canary", "TEXT"]] as const) {
      if (!columns.has(name)) this.sql.exec(`ALTER TABLE deployments ADD COLUMN ${name} ${type}`);
    }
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

  /** The active deployment of an app, its manifest, its suspension if the circuit breaker took it offline, and its canary if one runs. */
  active(appId: string): Pointer | null {
    const row = this.sql
      .exec<Row>("SELECT d.*, p.manifest FROM apps a JOIN deployments d ON d.id = a.active JOIN packages p ON p.digest = d.digest WHERE a.app_id = ?", appId)
      .toArray()[0];
    if (!row) return null;
    const out: Pointer = { deployment: toDeployment(row), manifest: JSON.parse(row.manifest as string) as RootstockManifest };
    const suspended = this.suspended(appId);
    if (suspended) out.suspended = suspended;
    const canary = this.sql
      .exec<Row>("SELECT d.*, p.manifest FROM deployments d JOIN packages p ON p.digest = d.digest WHERE d.app_id = ? AND d.status = 'canary'", appId)
      .toArray()[0];
    if (canary) {
      const deployment = toDeployment(canary);
      out.canary = { deployment, manifest: JSON.parse(canary.manifest as string) as RootstockManifest, percent: deployment.canary!.percent };
    }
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

  /** The highest schema version of any deployment of the app that was migrated (even if it failed its check or canary afterwards) or became active. */
  schemaHighWater(appId: string): number {
    const row = this.sql.exec<Row>("SELECT MAX(schema_version) AS v FROM deployments WHERE app_id = ? AND (activated_at IS NOT NULL OR migrated_at IS NOT NULL)", appId).toArray()[0];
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
        .exec<Row>(
          "SELECT id, status FROM deployments WHERE app_id = ? AND (status = 'canary' OR (status IN ('pending', 'migrating', 'checking', 'activating') AND created_at > ?))",
          input.appId, now - STALE_DEPLOYMENT_MS,
        )
        .toArray()[0];
      if (busy?.status === "canary") return err("E_CONFLICT", "a canary of this app is running; promote or abort it first (POST /v1/apps/{appId}/canary)", { deployment: busy.id });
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

  /** The migrations ran: the database is at the deployment's schema from now on, whatever happens next. */
  migrated(appId: string, id: string): void {
    this.sql.exec("UPDATE deployments SET status = 'checking', migrated_at = ? WHERE app_id = ? AND id = ? AND status = 'migrating'", Date.now(), appId, id);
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
      const state: CanaryState = { ...options, startedAt: now, deadline: now + options.minutes * 60_000, served: 0, failed: 0 };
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
      const state = JSON.parse(row.canary as string) as CanaryState;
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
        .filter((row) => canaryOf(row).deadline <= now)
        .map((row) => {
          const s = canaryOf(row);
          return this.endCanary(row, s, s.failed > s.maxErrorRate * Math.max(s.served, 1) ? "failed" : "promoted", { kind: "platform" });
        }),
    );
    const tenantId = this.sql.exec<Row>("SELECT value FROM meta WHERE key = 'tenant'").toArray()[0]?.value as string | undefined;
    if (!tenantId) return;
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

  /** Uninstall: no active deployment any more; history and packages stay. */
  uninstall(appId: string): boolean {
    return this.thenSchedule(() => {
      const canary = this.sql.exec<Row>("SELECT * FROM deployments WHERE app_id = ? AND status = 'canary'", appId).toArray()[0];
      if (canary) this.endCanary(canary, canaryOf(canary), "aborted");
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
    // A new deployment, or a rollback, starts with a clean record.
    this.clearBreaker(appId);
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
        at: now,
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
    const deadlines = this.sql
      .exec<Row>("SELECT canary FROM deployments WHERE status = 'canary'")
      .toArray()
      .map((r) => (JSON.parse(r.canary as string) as CanaryState).deadline);
    if (deadlines.length) void this.ctx.storage.setAlarm(Math.min(...deadlines));
    else void this.ctx.storage.deleteAlarm();
    return out;
  }

  private manifestOf(digest: string): RootstockManifest {
    return JSON.parse(this.sql.exec<Row>("SELECT manifest FROM packages WHERE digest = ?", digest).one().manifest as string) as RootstockManifest;
  }

  private activeId(appId: string): string | null {
    return (this.sql.exec<Row>("SELECT active FROM apps WHERE app_id = ?", appId).toArray()[0]?.active as string | null | undefined) ?? null;
  }
}

function toPackage(row: Row): StoredPackage {
  return { digest: row.digest as string, manifest: JSON.parse(row.manifest as string) as RootstockManifest, size: row.size as number, createdAt: row.created_at as number };
}

function canaryOf(row: Row): CanaryState {
  return JSON.parse(row.canary as string) as CanaryState;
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
  if (row.error != null) d.error = JSON.parse(row.error as string) as NonNullable<Deployment["error"]>;
  if (row.check_result != null) d.check = JSON.parse(row.check_result as string) as DeploymentCheck;
  if (row.canary != null) d.canary = JSON.parse(row.canary as string) as CanaryState;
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
