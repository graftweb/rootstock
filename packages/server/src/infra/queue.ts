import { DurableObject } from "cloudflare:workers";
import { RootstockError, type DeadLetter, type PlatformEvent, type PlatformEventOutcome, type QueueInfo } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { ALARM_START_MS, DELIVERY_TIMEOUT_MS, EVENTS_ENTRYPOINT, OFFLINE_CODES, OFFLINE_RETRY_MS, type Events } from "../internal.js";
import { logObject } from "../observe/index.js";
import { capture, type Result } from "./result.js";

/*
 * QueueObject: one per (tenant, app, queue binding). The queue's messages, dedup keys and dead
 * letters, and its delivery, driven by the object's alarm. The app's state object configures it
 * from the active manifest (configure), and stops it when the queue leaves the manifest or the app
 * is uninstalled; messages stay until the queue is configured again.
 *
 * Delivery is at least once, without ordering. Batches follow Cloudflare Queues: up to
 * maxBatchSize messages, a partial batch once its oldest message has waited maxWaitMs, at most
 * maxConcurrency batches in delivery at once. While the app is offline (suspended by the circuit
 * breaker, or without an active deployment) its messages wait: such a delivery counts no attempt.
 */

export const QUEUE_LIMITS = {
  messageBytes: 128 * 1024,
  batchMessages: 100,
  batchBytes: 256 * 1024,
  maxDelaySeconds: 12 * 3600,
  /** Messages waiting or in delivery, per queue. */
  backlog: 100_000,
  /** Dead letters kept per queue; past it, the oldest go. */
  deadLetters: 100_000,
  defaultMaxRetries: 3,
  dedupWindowMs: 10 * 60_000,
  defaultBatchSize: 10,
  maxBatchSize: 100,
  maxConcurrency: 10,
  maxWaitMs: 60_000,
} as const;

/** A lease outlives the delivery timeout by this much, so that only a lost delivery's lease expires. */
const LEASE_GRACE_MS = 60_000;

export interface QueueIdentity {
  tenantId: string;
  appId: string;
  binding: string;
}

export interface QueueSettings {
  maxRetries: number;
  deadLetter: boolean;
  maxBatchSize: number;
  maxConcurrency: number;
  maxWaitMs: number;
  /** Backlog (messages) at which the queue alerts; none when absent. */
  backlogAlert?: number;
}

export interface OutgoingMessage {
  body: string;
  delaySeconds?: number;
  dedupKey?: string;
}

/** Rows as they move from an app state object that held its queues itself. */
export interface QueueRows {
  messages: { id: string; body: string; attempts: number; enqueued_at: number; not_before: number }[];
  dead: { id: string; body: string; attempts: number; enqueued_at: number; failed_at: number; error: string | null }[];
  dedup: { key: string; expires: number }[];
}

interface MessageRow {
  id: string;
  body: string;
  attempts: number;
  enqueued_at: number;
  [column: string]: SqlStorageValue;
}

/** Fills the settings a stored configuration lacks with their defaults. */
export function queueSettings(q: Partial<QueueSettings>): QueueSettings {
  return {
    maxRetries: q.maxRetries ?? QUEUE_LIMITS.defaultMaxRetries,
    deadLetter: q.deadLetter ?? true,
    maxBatchSize: q.maxBatchSize ?? QUEUE_LIMITS.defaultBatchSize,
    maxConcurrency: q.maxConcurrency ?? 1,
    maxWaitMs: q.maxWaitMs ?? 0,
    ...(q.backlogAlert !== undefined ? { backlogAlert: q.backlogAlert } : {}),
  };
}

export class QueueObject extends DurableObject<PlatformEnv> {
  private readonly sql: SqlStorage;
  private inFlight = 0;

  constructor(ctx: DurableObjectState, env: PlatformEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.schema();
  }

  private schema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, body TEXT NOT NULL, attempts INTEGER NOT NULL,
        enqueued_at INTEGER NOT NULL, not_before INTEGER NOT NULL, lease_until INTEGER);
      CREATE INDEX IF NOT EXISTS messages_due ON messages (not_before);
      CREATE TABLE IF NOT EXISTS dedup (key TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dead (id TEXT PRIMARY KEY, body TEXT NOT NULL, attempts INTEGER NOT NULL,
        enqueued_at INTEGER NOT NULL, failed_at INTEGER NOT NULL, error TEXT);
    `);
  }

  // ---- Configuration ----

  /** The active manifest's settings, or null to stop delivering (messages are kept). */
  configure(who: QueueIdentity, settings: QueueSettings | null): Promise<Result<void>> {
    return capture(async () => {
      if (this.config("identity") === undefined) this.setConfig("identity", JSON.stringify(who));
      if (settings === null) {
        this.sql.exec("DELETE FROM config WHERE key = 'settings'");
        await this.ctx.storage.deleteAlarm();
        return;
      }
      this.setConfig("settings", JSON.stringify(settings));
      this.checkAlert(settings);
      await this.scheduleAlarm();
    });
  }

  /** Take over rows from the app state object (an upgrade from one object per app). Idempotent. */
  adopt(rows: QueueRows): Promise<Result<void>> {
    return capture(async () => {
      this.ctx.storage.transactionSync(() => {
        for (const m of rows.messages) this.sql.exec("INSERT OR IGNORE INTO messages VALUES (?, ?, ?, ?, ?, NULL)", m.id, m.body, m.attempts, m.enqueued_at, m.not_before);
        for (const d of rows.dead) this.sql.exec("INSERT OR IGNORE INTO dead VALUES (?, ?, ?, ?, ?, ?)", d.id, d.body, d.attempts, d.enqueued_at, d.failed_at, d.error);
        for (const k of rows.dedup) this.sql.exec("INSERT OR IGNORE INTO dedup VALUES (?, ?)", k.key, k.expires);
      });
      await this.scheduleAlarm();
    });
  }

  // ---- Sending ----

  send(messages: OutgoingMessage[]): Promise<Result<void>> {
    return capture(async () => {
      const settings = this.settings();
      if (!settings) throw new RootstockError("E_NOT_FOUND", "the queue is not in the active deployment");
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
      const backlog = this.backlog();
      if (backlog + messages.length > QUEUE_LIMITS.backlog) {
        throw new RootstockError("E_QUOTA", "the queue is full", { backlog, limit: QUEUE_LIMITS.backlog });
      }
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM dedup WHERE expires <= ?", now);
        for (const m of messages) {
          if (m.dedupKey !== undefined) {
            if (this.sql.exec("SELECT 1 FROM dedup WHERE key = ?", m.dedupKey).toArray().length > 0) continue;
            this.sql.exec("INSERT INTO dedup VALUES (?, ?)", m.dedupKey, now + QUEUE_LIMITS.dedupWindowMs);
          }
          this.sql.exec("INSERT INTO messages VALUES (?, ?, 0, ?, ?, NULL)", crypto.randomUUID(), m.body, now, now + Math.floor((m.delaySeconds ?? 0) * 1000));
        }
      });
      this.checkAlert(settings);
      await this.scheduleAlarm();
    });
  }

  // ---- Admin ----

  info(binding: string, fallback: Partial<QueueSettings> = {}): Promise<Result<QueueInfo>> {
    return capture(() => {
      const now = Date.now();
      const s = this.settings() ?? queueSettings(fallback);
      const oldest = this.sql.exec<{ t: number | null }>("SELECT min(enqueued_at) AS t FROM messages").one().t;
      return {
        binding,
        backlog: this.backlog(),
        inFlight: this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages WHERE lease_until > ?", now).one().n,
        deadLetter: this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM dead").one().n,
        maxRetries: s.maxRetries,
        deadLetterEnabled: s.deadLetter,
        maxBatchSize: s.maxBatchSize,
        maxConcurrency: s.maxConcurrency,
        maxWaitMs: s.maxWaitMs,
        ...(oldest !== null ? { oldestAgeMs: Math.max(0, now - oldest) } : {}),
        ...(s.backlogAlert !== undefined ? { backlogAlert: s.backlogAlert } : {}),
        alerting: this.config("alerting") === "true",
      };
    });
  }

  deadLetters(limit: number, cursor?: string): Promise<Result<{ items: DeadLetter[]; cursor?: string }>> {
    return capture(() => {
      const rows = this.sql
        .exec<{ id: string; body: string; attempts: number; enqueued_at: number; failed_at: number; error: string | null }>("SELECT * FROM dead WHERE id > ? ORDER BY id LIMIT ?", cursor ?? "", limit + 1)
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

  /** Move dead letters back to the queue with a fresh attempt count. */
  replay(ids?: string[]): Promise<Result<number>> {
    return capture(async () => {
      const now = Date.now();
      let moved = 0;
      type Dead = { id: string; body: string; enqueued_at: number };
      const move = (r: Dead) => {
        this.sql.exec("INSERT OR REPLACE INTO messages VALUES (?, ?, 0, ?, ?, NULL)", r.id, r.body, r.enqueued_at, now);
        this.sql.exec("DELETE FROM dead WHERE id = ?", r.id);
        moved++;
      };
      this.ctx.storage.transactionSync(() => {
        if (ids) {
          for (const id of new Set(ids)) {
            const r = this.sql.exec<Dead>("SELECT id, body, enqueued_at FROM dead WHERE id = ?", id).toArray()[0];
            if (r) move(r);
          }
          return;
        }
        // A page at a time: the dead letters need not fit in memory at once.
        for (;;) {
          const page = this.sql.exec<Dead>("SELECT id, body, enqueued_at FROM dead ORDER BY id LIMIT 500").toArray();
          if (page.length === 0) break;
          for (const r of page) move(r);
        }
      });
      const settings = this.settings();
      if (settings) this.checkAlert(settings);
      await this.scheduleAlarm();
      return moved;
    });
  }

  /** Delete the queue: messages, dedup keys, dead letters and settings (the app's data is purged). */
  clear(): Promise<Result<void>> {
    return capture(async () => {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.schema();
    });
  }

  purge(ids?: string[]): Promise<Result<number>> {
    return capture(() => {
      if (!ids) return this.sql.exec("DELETE FROM dead").rowsWritten;
      let n = 0;
      for (const id of ids) n += this.sql.exec("DELETE FROM dead WHERE id = ?", id).rowsWritten;
      return n;
    });
  }

  // ---- Delivery ----

  override async alarm(): Promise<void> {
    const running = new Set<Promise<void>>();
    const startUntil = Date.now() + ALARM_START_MS;
    for (;;) {
      const settings = this.settings();
      if (!settings) break;
      let wait: number | undefined;
      while (this.inFlight < settings.maxConcurrency && Date.now() < startUntil) {
        const ready = this.ready(settings);
        if (ready.waitUntil !== undefined) wait = ready.waitUntil;
        if (!ready.now) break;
        const batch = this.lease(settings.maxBatchSize);
        if (batch.length === 0) break;
        this.inFlight++;
        const delivery: Promise<void> = this.deliverBatch(batch).finally(() => {
          this.inFlight--;
          running.delete(delivery);
        });
        running.add(delivery);
      }
      if (running.size === 0) break;
      // Wake up when a delivery ends, or when a waiting partial batch is due.
      const timers: ReturnType<typeof setTimeout>[] = [];
      const waits: Promise<unknown>[] = [...running];
      if (wait !== undefined && Date.now() < startUntil) waits.push(new Promise((r) => timers.push(setTimeout(r, Math.max(0, wait! - Date.now())))));
      await Promise.race(waits);
      for (const t of timers) clearTimeout(t);
    }
    await this.scheduleAlarm();
  }

  /** Whether a batch should go now; otherwise when a partial batch will be due. */
  private ready(settings: QueueSettings): { now: boolean; waitUntil?: number } {
    const now = Date.now();
    const due = this.sql
      .exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(not_before) AS oldest FROM messages WHERE not_before <= ? AND (lease_until IS NULL OR lease_until <= ?)", now, now)
      .one();
    if (due.n === 0) return { now: false };
    if (due.n >= settings.maxBatchSize || settings.maxWaitMs === 0) return { now: true };
    const at = due.oldest! + settings.maxWaitMs;
    return at <= now ? { now: true } : { now: false, waitUntil: at };
  }

  private lease(size: number): MessageRow[] {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const rows = this.sql
        .exec<MessageRow>(
          "SELECT id, body, attempts, enqueued_at FROM messages WHERE not_before <= ? AND (lease_until IS NULL OR lease_until <= ?) ORDER BY not_before LIMIT ?",
          now,
          now,
          size,
        )
        .toArray();
      for (const r of rows) {
        r.attempts += 1;
        this.sql.exec("UPDATE messages SET attempts = ?, lease_until = ? WHERE id = ?", r.attempts, now + DELIVERY_TIMEOUT_MS + LEASE_GRACE_MS, r.id);
      }
      return rows;
    });
  }

  private async deliverBatch(batch: MessageRow[]): Promise<void> {
    const who = this.identity();
    const outcome = await this.deliver({
      type: "queue",
      event: { queue: who?.binding ?? "", messages: batch.map((m) => ({ id: m.id, body: JSON.parse(m.body) as unknown, attempts: m.attempts, timestamp: m.enqueued_at })) },
    });
    const settings = this.settings();
    if (settings) {
      this.settle(settings, batch, outcome);
      this.checkAlert(settings);
    }
  }

  private settle(settings: QueueSettings, batch: MessageRow[], outcome: PlatformEventOutcome): void {
    if (outcome.code !== undefined && OFFLINE_CODES.includes(outcome.code)) {
      // The app did not run: the batch waits, and the attempt it was leased with does not count.
      const at = Date.now() + OFFLINE_RETRY_MS;
      this.ctx.storage.transactionSync(() => {
        for (const m of batch) this.sql.exec("UPDATE messages SET attempts = attempts - 1, lease_until = NULL, not_before = max(not_before, ?) WHERE id = ?", at, m.id);
      });
      return;
    }
    const ok = outcome.status >= 200 && outcome.status < 300;
    const acked = new Set(outcome.result?.ack ?? []);
    const retries = new Map((outcome.result?.retry ?? []).map((r) => [r.id, r.delaySeconds]));
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const m of batch) {
        const retry = retries.has(m.id) || (!ok && !acked.has(m.id));
        if (!retry) {
          this.sql.exec("DELETE FROM messages WHERE id = ?", m.id);
        } else if (m.attempts > settings.maxRetries) {
          this.sql.exec("DELETE FROM messages WHERE id = ?", m.id);
          if (settings.deadLetter) {
            const error = ok ? "retried by the app" : (outcome.error ?? `status ${outcome.status}`);
            this.sql.exec("INSERT OR REPLACE INTO dead VALUES (?, ?, ?, ?, ?, ?)", m.id, m.body, m.attempts, m.enqueued_at, now, error);
          }
        } else {
          const delay = retries.get(m.id) ?? backoffSeconds(m.attempts);
          this.sql.exec("UPDATE messages SET lease_until = NULL, not_before = ? WHERE id = ?", now + Math.min(delay, QUEUE_LIMITS.maxDelaySeconds) * 1000, m.id);
        }
      }
      const over = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM dead").one().n - QUEUE_LIMITS.deadLetters;
      if (over > 0) this.sql.exec("DELETE FROM dead WHERE id IN (SELECT id FROM dead ORDER BY failed_at, id LIMIT ?)", over);
    });
  }

  private async deliver(event: PlatformEvent): Promise<PlatformEventOutcome> {
    const who = this.identity();
    if (!who) return { status: 0, error: "the queue has no identity yet" };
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

  /** The next time there may be work: a batch due now, a partial batch's wait, a later message, an expired lease. */
  private async scheduleAlarm(): Promise<void> {
    const settings = this.settings();
    if (!settings) return;
    const ready = this.ready(settings);
    const times = [
      ready.now ? Date.now() : ready.waitUntil,
      this.sql.exec<{ t: number | null }>("SELECT min(not_before) AS t FROM messages WHERE lease_until IS NULL AND not_before > ?", Date.now()).one().t,
      this.sql.exec<{ t: number | null }>("SELECT min(lease_until) AS t FROM messages").one().t,
    ].filter((t): t is number => typeof t === "number");
    if (times.length === 0) return;
    const at = Math.min(...times);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /** Alerts once when the backlog reaches the threshold; clears when it falls below. */
  private checkAlert(settings: QueueSettings): void {
    const alerting = this.config("alerting") === "true";
    const threshold = settings.backlogAlert;
    if (threshold === undefined) {
      if (alerting) this.setConfig("alerting", "false");
      return;
    }
    const backlog = this.backlog();
    if (!alerting && backlog >= threshold) {
      this.setConfig("alerting", "true");
      const who = this.identity();
      if (!who || !this.env.LOGS) return;
      const message = `queue ${who.binding}: backlog ${backlog} reached the alert threshold ${threshold}`;
      console.warn(JSON.stringify({ rootstock: "alert", tenantId: who.tenantId, appId: who.appId, resource: who.binding, backlog, threshold, message }));
      this.ctx.waitUntil(
        logObject(this.env, who.tenantId, who.appId)
          .append([{ type: "alert", at: Date.now(), resource: who.binding, backlog, threshold, message }])
          .catch(() => {}),
      );
    } else if (alerting && backlog < threshold) {
      this.setConfig("alerting", "false");
    }
  }

  // ---- Helpers ----

  private backlog(): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages").one().n;
  }

  private settings(): QueueSettings | undefined {
    const value = this.config("settings");
    return value === undefined ? undefined : (JSON.parse(value) as QueueSettings);
  }

  private identity(): QueueIdentity | undefined {
    const value = this.config("identity");
    return value === undefined ? undefined : (JSON.parse(value) as QueueIdentity);
  }

  private config(key: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM config WHERE key = ?", key).toArray()[0]?.value;
  }

  private setConfig(key: string, value: string): void {
    this.sql.exec("INSERT OR REPLACE INTO config VALUES (?, ?)", key, value);
  }
}

/** 10 s, 20 s, 40 s … up to 15 minutes. */
export function backoffSeconds(attempts: number): number {
  return Math.min(10 * 2 ** Math.max(0, attempts - 1), 900);
}
