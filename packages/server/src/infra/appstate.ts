import { DurableObject } from "cloudflare:workers";
import {
  RootstockError,
  type DeadLetter,
  type PlatformEvent,
  type PlatformEventOutcome,
  type QueueInfo,
  type ResourceDecision,
  type ScheduleInfo,
  type SecretInfo,
} from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { EVENTS_ENTRYPOINT, type Events } from "../internal.js";
import { nextRun, parseCron } from "./cron.js";
import { capture, type Result } from "./result.js";
import type { SealedSecret } from "./crypto.js";

/*
 * AppStateObject: one per (tenant, app). The host's resource decisions and the app's secrets
 * (sealed), the active manifest's queue and schedule settings, and the queues and schedules
 * themselves, driven by the object's alarm. Deliveries go through the runtime's events entrypoint.
 *
 * Queues deliver at least once, without ordering. Schedules run at least once per occurrence,
 * never overlapping themselves; occurrences missed while the platform was down collapse into one.
 */

export const QUEUE_LIMITS = {
  messageBytes: 128 * 1024,
  batchMessages: 100,
  batchBytes: 256 * 1024,
  maxDelaySeconds: 12 * 3600,
  backlog: 100_000,
  deliveryBatch: 10,
  defaultMaxRetries: 3,
  dedupWindowMs: 10 * 60_000,
} as const;

/** How long a delivery may take before it counts as failed. */
export const DELIVERY_TIMEOUT_MS = 10 * 60_000;
/** Failed scheduled runs are tried this many times in all. */
const SCHEDULE_ATTEMPTS = 3;
/** While another delivery of the same alarm is still running, queues are polled this often. */
const POLL_MS = 1000;

export interface Identity {
  tenantId: string;
  appId: string;
}

export interface ActiveConfig {
  /** quota: bytes the manifest asked for. */
  resources: { binding: string; type: "sql" | "kv" | "blob" | "queue"; shared?: string; access?: "r" | "rw"; quota?: number }[];
  queues: { binding: string; maxRetries: number; deadLetter: boolean }[];
  schedules: { name: string; cron: string; timezone: string }[];
}

export interface AppStateSnapshot {
  revision: number;
  installed: boolean;
  decisions: ResourceDecision[];
  active: ActiveConfig | null;
}

export interface OutgoingMessage {
  body: string;
  delaySeconds?: number;
  dedupKey?: string;
}

interface MessageRow {
  id: string;
  queue: string;
  body: string;
  attempts: number;
  enqueued_at: number;
  [column: string]: SqlStorageValue;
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
  private runningSchedules = 0;

  constructor(ctx: DurableObjectState, env: PlatformEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS decisions (binding TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, iv BLOB NOT NULL, ciphertext BLOB NOT NULL,
        updated_at INTEGER NOT NULL, fingerprint TEXT NOT NULL);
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
      await this.scheduleAlarm();
    });
  }

  uninstall(): Promise<Result<void>> {
    return capture(async () => {
      this.setConfig("installed", "false");
      this.bump();
      await this.ctx.storage.deleteAlarm();
    });
  }

  // ---- Queues ----

  send(queue: string, messages: OutgoingMessage[]): Promise<Result<void>> {
    return capture(async () => {
      const config = this.activeConfig()?.queues.find((q) => q.binding === queue);
      if (!config) throw new RootstockError("E_NOT_FOUND", `no queue ${queue} in the active deployment`);
      if (messages.length === 0) return;
      if (messages.length > QUEUE_LIMITS.batchMessages) {
        throw new RootstockError("E_PAYLOAD_TOO_LARGE", `a batch has at most ${QUEUE_LIMITS.batchMessages} messages`);
      }
      let total = 0;
      for (const m of messages) {
        if (typeof m.body !== "string") throw new RootstockError("E_INVALID_REQUEST", "a message body must be JSON text");
        const bytes = new TextEncoder().encode(m.body).byteLength;
        total += bytes;
        if (bytes > QUEUE_LIMITS.messageBytes) throw new RootstockError("E_PAYLOAD_TOO_LARGE", `a message is at most ${QUEUE_LIMITS.messageBytes} bytes as JSON`);
        const delay = m.delaySeconds ?? 0;
        if (!Number.isFinite(delay) || delay < 0 || delay > QUEUE_LIMITS.maxDelaySeconds) {
          throw new RootstockError("E_INVALID_REQUEST", `delaySeconds must be between 0 and ${QUEUE_LIMITS.maxDelaySeconds}`);
        }
      }
      if (total > QUEUE_LIMITS.batchBytes) throw new RootstockError("E_PAYLOAD_TOO_LARGE", `a batch is at most ${QUEUE_LIMITS.batchBytes} bytes`);
      const backlog = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages").one().n;
      if (backlog + messages.length > QUEUE_LIMITS.backlog) {
        throw new RootstockError("E_QUOTA", "the app's queues are full", { backlog, limit: QUEUE_LIMITS.backlog });
      }
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM dedup WHERE expires <= ?", now);
        for (const m of messages) {
          if (m.dedupKey !== undefined) {
            const seen = this.sql.exec("SELECT 1 FROM dedup WHERE queue = ? AND key = ?", queue, m.dedupKey).toArray().length > 0;
            if (seen) continue;
            this.sql.exec("INSERT INTO dedup VALUES (?, ?, ?)", queue, m.dedupKey, now + QUEUE_LIMITS.dedupWindowMs);
          }
          this.sql.exec(
            "INSERT INTO messages VALUES (?, ?, ?, 0, ?, ?, NULL)",
            crypto.randomUUID(),
            queue,
            m.body,
            now,
            now + Math.floor((m.delaySeconds ?? 0) * 1000),
          );
        }
      });
      await this.scheduleAlarm();
    });
  }

  queues(): Promise<Result<QueueInfo[]>> {
    return capture(() => {
      const now = Date.now();
      return (this.activeConfig()?.queues ?? []).map((q) => ({
        binding: q.binding,
        backlog: this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages WHERE queue = ?", q.binding).one().n,
        inFlight: this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages WHERE queue = ? AND lease_until > ?", q.binding, now).one().n,
        deadLetter: this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM dead WHERE queue = ?", q.binding).one().n,
        maxRetries: q.maxRetries,
        deadLetterEnabled: q.deadLetter,
      }));
    });
  }

  deadLetters(queue: string, limit: number, cursor?: string): Promise<Result<{ items: DeadLetter[]; cursor?: string }>> {
    return capture(() => {
      const rows = this.sql
        .exec<{ id: string; body: string; attempts: number; enqueued_at: number; failed_at: number; error: string | null }>(
          "SELECT * FROM dead WHERE queue = ? AND id > ? ORDER BY id LIMIT ?",
          queue,
          cursor ?? "",
          limit + 1,
        )
        .toArray();
      const items = rows.slice(0, limit).map((r) => ({
        id: r.id,
        body: JSON.parse(r.body) as unknown,
        attempts: r.attempts,
        timestamp: r.enqueued_at,
        failedAt: r.failed_at,
        ...(r.error !== null ? { error: r.error } : {}),
      }));
      return { items, ...(rows.length > limit ? { cursor: items[items.length - 1]!.id } : {}) };
    });
  }

  /** Move dead letters back to their queue with a fresh attempt count. */
  replay(queue: string, ids?: string[]): Promise<Result<number>> {
    return capture(async () => {
      const now = Date.now();
      let moved = 0;
      this.ctx.storage.transactionSync(() => {
        const rows = this.sql.exec<{ id: string; body: string; enqueued_at: number }>("SELECT id, body, enqueued_at FROM dead WHERE queue = ?", queue).toArray();
        for (const r of rows) {
          if (ids && !ids.includes(r.id)) continue;
          this.sql.exec("INSERT OR REPLACE INTO messages VALUES (?, ?, ?, 0, ?, ?, NULL)", r.id, queue, r.body, r.enqueued_at, now);
          this.sql.exec("DELETE FROM dead WHERE id = ?", r.id);
          moved++;
        }
      });
      await this.scheduleAlarm();
      return moved;
    });
  }

  purge(queue: string, ids?: string[]): Promise<Result<number>> {
    return capture(() => {
      if (!ids) return this.sql.exec("DELETE FROM dead WHERE queue = ?", queue).rowsWritten;
      let n = 0;
      for (const id of ids) n += this.sql.exec("DELETE FROM dead WHERE queue = ? AND id = ?", queue, id).rowsWritten;
      return n;
    });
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
    const now = Date.now();
    const work: Promise<void>[] = [];
    for (const row of this.sql.exec<ScheduleRow>("SELECT * FROM schedules WHERE coalesce(retry_at, next_run) <= ?", now).toArray()) {
      work.push(this.runSchedule(row, now));
    }
    for (const q of this.activeConfig()?.queues ?? []) work.push(this.drain(q));
    await Promise.allSettled(work);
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
    this.runningSchedules++;
    let outcome: PlatformEventOutcome;
    try {
      outcome = await this.deliver({ type: "scheduled", event: { name: row.name, cron: row.cron, scheduledTime: due, attempt } });
    } finally {
      this.runningSchedules--;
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

  /** Deliver due batches of one queue until none is due and no other delivery of this alarm runs. */
  private async drain(queue: { binding: string; maxRetries: number; deadLetter: boolean }): Promise<void> {
    for (;;) {
      const batch = this.lease(queue.binding);
      if (batch.length === 0) {
        if (this.runningSchedules === 0) return;
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        continue;
      }
      const outcome = await this.deliver({
        type: "queue",
        event: {
          queue: queue.binding,
          messages: batch.map((m) => ({ id: m.id, body: JSON.parse(m.body) as unknown, attempts: m.attempts, timestamp: m.enqueued_at })),
        },
      });
      this.settle(queue, batch, outcome);
    }
  }

  private lease(queue: string): MessageRow[] {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const rows = this.sql
        .exec<MessageRow>(
          "SELECT * FROM messages WHERE queue = ? AND not_before <= ? AND (lease_until IS NULL OR lease_until <= ?) ORDER BY not_before LIMIT ?",
          queue,
          now,
          now,
          QUEUE_LIMITS.deliveryBatch,
        )
        .toArray();
      for (const r of rows) {
        r.attempts += 1;
        this.sql.exec("UPDATE messages SET attempts = ?, lease_until = ? WHERE id = ?", r.attempts, now + DELIVERY_TIMEOUT_MS + 60_000, r.id);
      }
      return rows;
    });
  }

  private settle(queue: { binding: string; maxRetries: number; deadLetter: boolean }, batch: MessageRow[], outcome: PlatformEventOutcome): void {
    const ok = outcome.status >= 200 && outcome.status < 300;
    const acked = new Set(outcome.result?.ack ?? []);
    const retries = new Map((outcome.result?.retry ?? []).map((r) => [r.id, r.delaySeconds]));
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const m of batch) {
        const retry = retries.has(m.id) || (!ok && !acked.has(m.id));
        if (!retry) {
          this.sql.exec("DELETE FROM messages WHERE id = ?", m.id);
        } else if (m.attempts > queue.maxRetries) {
          this.sql.exec("DELETE FROM messages WHERE id = ?", m.id);
          if (queue.deadLetter) {
            const error = ok ? "retried by the app" : (outcome.error ?? `status ${outcome.status}`);
            this.sql.exec("INSERT OR REPLACE INTO dead VALUES (?, ?, ?, ?, ?, ?, ?)", m.id, queue.binding, m.body, m.attempts, m.enqueued_at, now, error);
          }
        } else {
          const delay = retries.get(m.id) ?? backoffSeconds(m.attempts);
          this.sql.exec("UPDATE messages SET lease_until = NULL, not_before = ? WHERE id = ?", now + Math.min(delay, QUEUE_LIMITS.maxDelaySeconds) * 1000, m.id);
        }
      }
    });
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
      this.sql.exec<{ t: number | null }>("SELECT min(not_before) AS t FROM messages WHERE lease_until IS NULL").one().t,
      this.sql.exec<{ t: number | null }>("SELECT min(lease_until) AS t FROM messages").one().t,
      this.sql.exec<{ t: number | null }>("SELECT min(coalesce(retry_at, next_run)) AS t FROM schedules").one().t,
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

/** 10 s, 20 s, 40 s … up to 15 minutes. */
export function backoffSeconds(attempts: number): number {
  return Math.min(10 * 2 ** Math.max(0, attempts - 1), 900);
}
