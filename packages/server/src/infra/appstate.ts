import { DurableObject } from "cloudflare:workers";
import { type PlatformEvent, type PlatformEventOutcome, type ResourceDecision, type ScheduleInfo, type SecretInfo } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { ALARM_START_MS, DELIVERY_TIMEOUT_MS, EVENTS_ENTRYPOINT, OFFLINE_CODES, type Events } from "../internal.js";
import { nextRun, parseCron } from "./cron.js";
import type { SealedSecret } from "./crypto.js";
import { queueObject } from "./objects.js";
import { queueSettings, type QueueRows, type QueueSettings } from "./queue.js";
import { capture, unwrap, type Result } from "./result.js";

/*
 * AppStateObject: one per (tenant, app). The host's resource decisions and the app's secrets
 * (sealed), the active manifest's queue and schedule settings, and the schedules themselves,
 * driven by the object's alarm. Deliveries go through the runtime's events entrypoint.
 *
 * Each queue is its own QueueObject (queue.ts), which this object configures on activation and
 * stops on uninstall. Objects written before queues had their own objects still hold messages
 * in the tables below; moveQueues hands them over, once.
 *
 * Schedules run at least once per occurrence, never overlapping themselves; occurrences missed
 * while the platform was down, or while an earlier run of the same schedule was still going,
 * collapse into one. Schedules do not wait for each other. While the app is offline (suspended by
 * the circuit breaker, or without an active deployment) its occurrences are skipped.
 */

/** Failed scheduled runs are tried this many times in all. */
const SCHEDULE_ATTEMPTS = 3;
/** Rows handed to a queue object per call when moving queues, by size of their bodies. */
const MOVE_BYTES = 4 << 20;

export interface Identity {
  tenantId: string;
  appId: string;
}

export interface ActiveConfig {
  /** quota: bytes the manifest asked for. */
  resources: { binding: string; type: "sql" | "kv" | "blob" | "queue"; shared?: string; access?: "r" | "rw"; quota?: number }[];
  /** Stored by earlier versions with maxRetries and deadLetter only: read through queueSettings(). */
  queues: ({ binding: string } & QueueSettings)[];
  schedules: { name: string; cron: string; timezone: string }[];
}

export interface AppStateSnapshot {
  revision: number;
  installed: boolean;
  decisions: ResourceDecision[];
  active: ActiveConfig | null;
}

interface ScheduleRow {
  name: string;
  cron: string;
  timezone: string;
  next_run: number | null;
  retry_at: number | null;
  due: number | null;
  attempt: number;
  running_since: number | null;
  last_run: number | null;
  last_status: string | null;
  [column: string]: SqlStorageValue;
}

export class AppStateObject extends DurableObject<PlatformEnv> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: PlatformEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.schema();
  }

  private schema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS decisions (binding TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, iv BLOB NOT NULL, ciphertext BLOB NOT NULL,
        updated_at INTEGER NOT NULL, fingerprint TEXT NOT NULL);
      -- messages, dedup and dead: queues before they had their own objects (moveQueues).
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, queue TEXT NOT NULL, body TEXT NOT NULL, attempts INTEGER NOT NULL,
        enqueued_at INTEGER NOT NULL, not_before INTEGER NOT NULL, lease_until INTEGER);
      CREATE INDEX IF NOT EXISTS messages_due ON messages (queue, not_before);
      CREATE TABLE IF NOT EXISTS dedup (queue TEXT NOT NULL, key TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (queue, key));
      CREATE TABLE IF NOT EXISTS dead (id TEXT PRIMARY KEY, queue TEXT NOT NULL, body TEXT NOT NULL, attempts INTEGER NOT NULL,
        enqueued_at INTEGER NOT NULL, failed_at INTEGER NOT NULL, error TEXT);
      CREATE TABLE IF NOT EXISTS schedules (name TEXT PRIMARY KEY, cron TEXT NOT NULL, timezone TEXT NOT NULL,
        next_run INTEGER, retry_at INTEGER, due INTEGER, attempt INTEGER NOT NULL DEFAULT 0, running_since INTEGER,
        last_run INTEGER, last_status TEXT);
    `);
  }

  // ---- State ----

  snapshot(): Promise<Result<AppStateSnapshot>> {
    return capture(() => ({
      revision: Number(this.config("revision") ?? 0),
      installed: this.config("installed") !== "false",
      decisions: this.sql.exec<{ value: string }>("SELECT value FROM decisions ORDER BY binding").toArray().map((r) => JSON.parse(r.value) as ResourceDecision),
      active: this.activeConfig(),
    }));
  }

  setDecisions(who: Identity, decisions: ResourceDecision[]): Promise<Result<number>> {
    return capture(() => {
      this.remember(who);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM decisions");
        for (const d of decisions) this.sql.exec("INSERT INTO decisions VALUES (?, ?)", d.binding, JSON.stringify(d));
      });
      return this.bump();
    });
  }

  // ---- Secrets ----

  secretList(): Promise<Result<SecretInfo[]>> {
    return capture(() =>
      this.sql
        .exec<{ name: string; updated_at: number; fingerprint: string }>("SELECT name, updated_at, fingerprint FROM secrets ORDER BY name")
        .toArray()
        .map((r) => ({ name: r.name, set: true, updatedAt: r.updated_at, fingerprint: r.fingerprint })),
    );
  }

  secretPut(who: Identity, name: string, sealed: SealedSecret, fingerprint: string): Promise<Result<SecretInfo>> {
    return capture(() => {
      this.remember(who);
      const updatedAt = Date.now();
      this.sql.exec("INSERT OR REPLACE INTO secrets VALUES (?, ?, ?, ?, ?)", name, sealed.iv, sealed.ciphertext, updatedAt, fingerprint);
      this.bump();
      return { name, set: true, updatedAt, fingerprint };
    });
  }

  secretDelete(name: string): Promise<Result<boolean>> {
    return capture(() => {
      const deleted = this.sql.exec("DELETE FROM secrets WHERE name = ?", name).rowsWritten > 0;
      if (deleted) this.bump();
      return deleted;
    });
  }

  /** Sealed values, for the platform to open while building an app's env. Never leaves the platform. */
  secretsSealed(): Promise<Result<{ name: string; sealed: SealedSecret }[]>> {
    return capture(() =>
      this.sql
        .exec<{ name: string; iv: ArrayBuffer; ciphertext: ArrayBuffer }>("SELECT name, iv, ciphertext FROM secrets")
        .toArray()
        .map((r) => ({ name: r.name, sealed: { iv: r.iv, ciphertext: r.ciphertext } })),
    );
  }

  // ---- Activation ----

  activate(who: Identity, config: ActiveConfig): Promise<Result<void>> {
    return capture(async () => {
      this.remember(who);
      const previous = this.activeConfig();
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.setConfig("active", JSON.stringify(config));
        this.setConfig("installed", "true");
        const names = new Set(config.schedules.map((s) => s.name));
        for (const row of this.sql.exec<{ name: string }>("SELECT name FROM schedules").toArray()) {
          if (!names.has(row.name)) this.sql.exec("DELETE FROM schedules WHERE name = ?", row.name);
        }
        for (const s of config.schedules) {
          const existing = this.sql.exec<ScheduleRow>("SELECT * FROM schedules WHERE name = ?", s.name).toArray()[0];
          if (existing && existing.cron === s.cron && existing.timezone === s.timezone) continue;
          const next = nextRun(parseCron(s.cron), s.timezone, now) ?? null;
          if (existing) {
            this.sql.exec("UPDATE schedules SET cron = ?, timezone = ?, next_run = ?, retry_at = NULL WHERE name = ?", s.cron, s.timezone, next, s.name);
          } else {
            this.sql.exec("INSERT INTO schedules (name, cron, timezone, next_run) VALUES (?, ?, ?, ?)", s.name, s.cron, s.timezone, next);
          }
        }
        this.bump();
      });
      await this.syncQueues(previous);
      await this.moveLegacyQueues();
      await this.scheduleAlarm();
    });
  }

  uninstall(): Promise<Result<void>> {
    return capture(async () => {
      const active = this.activeConfig();
      this.setConfig("installed", "false");
      this.bump();
      await this.ctx.storage.deleteAlarm();
      await this.syncQueues(active);
    });
  }

  /**
   * Delete everything the app keeps here (decisions, secrets, messages, dead letters, schedules,
   * the active settings), leaving it uninstalled. The identity stays, and the revision moves on,
   * so an env built before the purge is never reused.
   */
  purgeData(): Promise<Result<void>> {
    return capture(async () => {
      const identity = this.config("identity");
      const revision = Number(this.config("revision") ?? 0);
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.schema();
      this.ctx.storage.transactionSync(() => {
        if (identity !== undefined) this.setConfig("identity", identity);
        this.setConfig("revision", String(revision + 1));
        this.setConfig("installed", "false");
        // The queues' objects were cleared with the app's resources; nothing is left to move to them.
        this.setConfig("queues", "objects");
      });
    });
  }

  /** Ask the app to delete what it holds about a user (a purge-user event). */
  purgeUser(userId: string): Promise<Result<PlatformEventOutcome>> {
    return capture(() => this.deliver({ type: "purge-user", event: { userId } }));
  }

  // ---- Queues ----

  /**
   * Configure the queue objects of the active manifest and stop the ones it no longer has (all
   * of them once uninstalled). `previous`: the configuration before this change.
   */
  private async syncQueues(previous: ActiveConfig | null): Promise<void> {
    const who = this.identity();
    if (!who) return;
    const installed = this.config("installed") !== "false";
    const active = installed ? (this.activeConfig()?.queues ?? []) : [];
    const names = new Set(active.map((q) => q.binding));
    await Promise.all([
      ...active.map(async (q) => {
        const { binding, ...settings } = q;
        unwrap(await queueObject(this.env, who.tenantId, who.appId, binding).configure({ ...who, binding }, queueSettings(settings)));
      }),
      ...(previous?.queues ?? [])
        .filter((q) => !names.has(q.binding))
        .map(async (q) => unwrap(await queueObject(this.env, who.tenantId, who.appId, q.binding).configure({ ...who, binding: q.binding }, null))),
    ]);
    this.setConfig("queues", "objects");
  }

  /**
   * Objects written before queues had their own: configure the queue objects, and hand over the
   * messages, dead letters and dedup keys still in this object. Idempotent; nothing to do after
   * the first time.
   */
  moveQueues(): Promise<Result<void>> {
    return capture(async () => {
      if (this.config("queues") === "objects" && !this.hasLegacyRows()) return;
      await this.syncQueues(null);
      await this.moveLegacyQueues();
    });
  }

  private hasLegacyRows(): boolean {
    return this.sql.exec("SELECT 1 FROM messages UNION ALL SELECT 1 FROM dead LIMIT 1").toArray().length > 0;
  }

  private async moveLegacyQueues(): Promise<void> {
    const who = this.identity();
    if (!who) return;
    for (;;) {
      const queue = this.sql.exec<{ queue: string }>("SELECT queue FROM messages UNION SELECT queue FROM dead LIMIT 1").toArray()[0]?.queue;
      if (queue === undefined) break;
      const rows: QueueRows = { messages: [], dead: [], dedup: [] };
      let bytes = 0;
      for (const m of this.sql.exec<QueueRows["messages"][number] & Record<string, SqlStorageValue>>("SELECT id, body, attempts, enqueued_at, not_before FROM messages WHERE queue = ?", queue)) {
        if (bytes > 0 && bytes + m.body.length > MOVE_BYTES) break;
        bytes += m.body.length;
        rows.messages.push({ id: m.id, body: m.body, attempts: m.attempts, enqueued_at: m.enqueued_at, not_before: m.not_before });
      }
      for (const d of this.sql.exec<QueueRows["dead"][number] & Record<string, SqlStorageValue>>("SELECT id, body, attempts, enqueued_at, failed_at, error FROM dead WHERE queue = ?", queue)) {
        if (bytes > 0 && bytes + d.body.length > MOVE_BYTES) break;
        bytes += d.body.length;
        rows.dead.push({ id: d.id, body: d.body, attempts: d.attempts, enqueued_at: d.enqueued_at, failed_at: d.failed_at, error: d.error });
      }
      rows.dedup = this.sql.exec<{ key: string; expires: number }>("SELECT key, expires FROM dedup WHERE queue = ?", queue).toArray().map((k) => ({ key: k.key, expires: k.expires }));
      unwrap(await queueObject(this.env, who.tenantId, who.appId, queue).adopt(rows));
      this.ctx.storage.transactionSync(() => {
        for (const m of rows.messages) this.sql.exec("DELETE FROM messages WHERE id = ?", m.id);
        for (const d of rows.dead) this.sql.exec("DELETE FROM dead WHERE id = ?", d.id);
        if (rows.dedup.length) this.sql.exec("DELETE FROM dedup WHERE queue = ?", queue);
      });
    }
  }

  schedules(): Promise<Result<ScheduleInfo[]>> {
    return capture(() =>
      this.sql
        .exec<ScheduleRow>("SELECT * FROM schedules ORDER BY name")
        .toArray()
        .map((r) => ({
          name: r.name,
          cron: r.cron,
          timezone: r.timezone,
          ...(r.next_run !== null ? { nextRun: r.next_run } : {}),
          ...(r.last_run !== null ? { lastRun: r.last_run } : {}),
          ...(r.last_status !== null ? { lastStatus: r.last_status as "ok" | "failed" | "skipped" } : {}),
          running: r.running_since !== null,
        })),
    );
  }

  // ---- Delivery ----

  override async alarm(): Promise<void> {
    if (this.config("installed") === "false" || !this.activeConfig()) return;
    // An object that still delivers its own queues (written by an earlier version) hands them over.
    if (this.config("queues") !== "objects" || this.hasLegacyRows()) unwrap(await this.moveQueues());
    // Each due schedule starts when it is due, also while others still run; an alarm only starts
    // deliveries for ALARM_START_MS, the next alarm takes over after that.
    const running = new Map<string, Promise<void>>();
    const startUntil = Date.now() + ALARM_START_MS;
    for (;;) {
      const now = Date.now();
      let next: number | undefined;
      if (now < startUntil) {
        for (const row of this.sql.exec<ScheduleRow & { at: number }>("SELECT *, coalesce(retry_at, next_run) AS at FROM schedules WHERE coalesce(retry_at, next_run) IS NOT NULL").toArray()) {
          if (running.has(row.name)) continue;
          if (row.at > now) {
            next = Math.min(next ?? Infinity, row.at);
            continue;
          }
          const run = this.runSchedule(row, now)
            .catch(() => {})
            .finally(() => running.delete(row.name));
          running.set(row.name, run);
        }
      }
      if (running.size === 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waits: Promise<unknown>[] = [...running.values()];
      if (next !== undefined) waits.push(new Promise((r) => (timer = setTimeout(r, Math.max(0, Math.min(next!, startUntil) - Date.now())))));
      await Promise.race(waits);
      if (timer !== undefined) clearTimeout(timer);
    }
    await this.scheduleAlarm();
  }

  private async runSchedule(row: ScheduleRow, now: number): Promise<void> {
    const cron = parseCron(row.cron);
    const retrying = row.retry_at !== null && row.retry_at <= now;
    if (row.running_since !== null && now - row.running_since < DELIVERY_TIMEOUT_MS + 60_000) {
      // Still running: this occurrence is skipped, the schedule never overlaps itself.
      this.sql.exec("UPDATE schedules SET next_run = ?, last_status = 'skipped' WHERE name = ?", nextRun(cron, row.timezone, now) ?? null, row.name);
      return;
    }
    const due = retrying ? (row.due ?? now) : (row.next_run ?? now);
    const attempt = retrying ? row.attempt + 1 : 1;
    this.sql.exec(
      "UPDATE schedules SET running_since = ?, due = ?, attempt = ?, retry_at = NULL, next_run = ? WHERE name = ?",
      now,
      due,
      attempt,
      retrying ? row.next_run : (nextRun(cron, row.timezone, now) ?? null),
      row.name,
    );
    const outcome = await this.deliver({ type: "scheduled", event: { name: row.name, cron: row.cron, scheduledTime: due, attempt } });
    if (outcome.code !== undefined && OFFLINE_CODES.includes(outcome.code)) {
      // The app did not run: the occurrence is skipped, without a retry.
      this.sql.exec("UPDATE schedules SET running_since = NULL, last_run = ?, last_status = 'skipped', retry_at = NULL WHERE name = ?", now, row.name);
      return;
    }
    const ok = outcome.status >= 200 && outcome.status < 300;
    const retryAt = !ok && attempt < SCHEDULE_ATTEMPTS ? Date.now() + 60_000 * attempt : null;
    this.sql.exec(
      "UPDATE schedules SET running_since = NULL, last_run = ?, last_status = ?, retry_at = ? WHERE name = ?",
      now,
      ok ? "ok" : "failed",
      retryAt,
      row.name,
    );
  }

  private async deliver(event: PlatformEvent): Promise<PlatformEventOutcome> {
    const who = this.identity();
    if (!who) return { status: 0, error: "the app state has no identity yet" };
    const events = (this.ctx.exports as unknown as Record<string, Events>)[EVENTS_ENTRYPOINT];
    if (!events) return { status: 0, error: "the runtime has no events entrypoint" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        events.deliver(who.tenantId, who.appId, event),
        new Promise<PlatformEventOutcome>((resolve) => {
          timer = setTimeout(() => resolve({ status: 0, error: "timeout" }), DELIVERY_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      return { status: 0, error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async scheduleAlarm(): Promise<void> {
    if (this.config("installed") === "false") return;
    const times = [
      this.sql.exec<{ t: number | null }>("SELECT min(coalesce(retry_at, next_run)) AS t FROM schedules").one().t,
      // Rows of an earlier version's queues: moved on the next alarm.
      this.hasLegacyRows() ? Date.now() : null,
    ].filter((t): t is number => t !== null);
    if (times.length === 0) return;
    const at = Math.min(...times);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  // ---- Helpers ----

  private config(key: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM config WHERE key = ?", key).toArray()[0]?.value;
  }

  private setConfig(key: string, value: string): void {
    this.sql.exec("INSERT OR REPLACE INTO config VALUES (?, ?)", key, value);
  }

  private bump(): number {
    const revision = Number(this.config("revision") ?? 0) + 1;
    this.setConfig("revision", String(revision));
    return revision;
  }

  private activeConfig(): ActiveConfig | null {
    const value = this.config("active");
    return value === undefined ? null : (JSON.parse(value) as ActiveConfig);
  }

  private remember(who: Identity): void {
    if (this.config("identity") === undefined) this.setConfig("identity", JSON.stringify(who));
  }

  private identity(): Identity | undefined {
    const value = this.config("identity");
    return value === undefined ? undefined : (JSON.parse(value) as Identity);
  }
}

