/*
 * The observation object of one app, one SQLite Durable Object per (tenant, app):
 *
 *   - its log: requests, platform events and what its worker logged. A ring buffer: past
 *     MAX_ENTRIES or RETENTION_MS the oldest entries go.
 *   - its meter (meter.ts): counters per 5 minutes (kept 35 days) and per day (400 days).
 *   - the tenant's usage alerts for it: each flush checks the rules on the current hour and day,
 *     and calls the tenant's webhook once per rule and window, with retries from the alarm. The
 *     circuit breaker's suspensions and resumptions of the app go to the same webhook.
 */
import { DurableObject } from "cloudflare:workers";
import { METRICS, type BreakerAlertEvent, type LogEntry, type LogEntryType, type LogPage, type MetricName, type MetricsPoint, type MetricsSeries, type UsageAlertEvent, type UsageAlertRule, type WebhookEvent } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { BUCKET_MS, BUCKET_RETENTION_MS, DAILY_RETENTION_MS, DAY_MS, add, isEmpty, zero, type Counters } from "./meter.js";
import { webhookConfig, sign, type WebhookConfig } from "./webhook.js";
import { withLegacyEntry, withLegacyEvent } from "../legacy.js";
import { outboundFetch } from "../outbound.js";

/** Entries kept per app. */
export const MAX_ENTRIES = 5000;
/** Entries older than this are dropped. */
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Most entries one page returns. */
export const MAX_PAGE = 1000;
/** Most points one series returns. */
export const MAX_POINTS = 2000;
/** How long the tenant's alert rules are trusted before they are read again. */
const RULES_TTL_MS = 30_000;
/** Webhook deliveries are tried this many times, backing off from RETRY_MS to an hour. */
const MAX_ATTEMPTS = 12;
const RETRY_MS = 30_000;
const WEBHOOK_TIMEOUT_MS = 10_000;

/** An entry before the log numbered it. */
export type NewLogEntry = LogEntry extends infer E ? (E extends LogEntry ? Omit<E, "id"> : never) : never;

export interface LogQuery {
  limit: number;
  /** Entries after this id, oldest first. */
  after?: number;
  /** Entries before this id; without after, the newest ones. */
  before?: number;
  type?: LogEntryType;
  requestId?: string;
}

type Row = { seq: number; data: string };

const COLUMNS = METRICS.map((m) => `"${m}" INTEGER NOT NULL DEFAULT 0`).join(", ");
const NAMES = METRICS.map((m) => `"${m}"`).join(", ");
const UPSERT = (table: string) =>
  `INSERT INTO ${table} (bucket, ${NAMES}) VALUES (?, ${METRICS.map(() => "?").join(", ")}) ON CONFLICT (bucket) DO UPDATE SET ${METRICS.map((m) => `"${m}" = "${m}" + excluded."${m}"`).join(", ")}`;
const WINDOWS: Record<UsageAlertRule["window"], number> = { "1h": 60 * 60_000, "1d": DAY_MS };

export class LogObject extends DurableObject<PlatformEnv> {
  private readonly sql: SqlStorage;
  private rules: { at: number; config: WebhookConfig | null } | undefined;

  constructor(ctx: DurableObjectState, env: PlatformEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.schema();
  }

  private schema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL, request_id TEXT, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS entries_request ON entries (request_id) WHERE request_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_at ON entries (at);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_5m (bucket INTEGER PRIMARY KEY, ${COLUMNS});
      CREATE TABLE IF NOT EXISTS usage_1d (bucket INTEGER PRIMARY KEY, ${COLUMNS});
      CREATE TABLE IF NOT EXISTS alerts_sent (rule TEXT NOT NULL, window_start INTEGER NOT NULL, PRIMARY KEY (rule, window_start));
      CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, body TEXT NOT NULL, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, last_error TEXT);
    `);
  }

  /**
   * Add log entries and counters (at `at`, the batch's time). `who` names the app the first
   * time, for the alerts.
   */
  async append(entries: NewLogEntry[], counters: Counters = {}, who?: { tenantId: string; appId: string }, at = Date.now()): Promise<void> {
    if (who && this.meta("tenant") === undefined) {
      this.setMeta("tenant", who.tenantId);
      this.setMeta("app", who.appId);
    }
    const metered = !isEmpty(counters);
    this.ctx.storage.transactionSync(() => {
      for (const e of entries) this.sql.exec("INSERT INTO entries (at, type, request_id, data) VALUES (?, ?, ?, ?)", e.occurredAt, e.type, e.requestId ?? null, JSON.stringify(e));
      if (entries.length) {
        const last = this.sql.exec<{ seq: number }>("SELECT max(seq) AS seq FROM entries").one().seq;
        // Two range deletes on indexes: one with OR would scan the table.
        this.sql.exec("DELETE FROM entries WHERE seq <= ?", last - MAX_ENTRIES);
        this.sql.exec("DELETE FROM entries WHERE at < ?", Date.now() - RETENTION_MS);
      }
      if (metered) {
        const values = METRICS.map((m) => Math.round(counters[m] ?? 0));
        this.sql.exec(UPSERT("usage_5m"), at - (at % BUCKET_MS), ...values);
        this.sql.exec(UPSERT("usage_1d"), at - (at % DAY_MS), ...values);
        this.sql.exec("DELETE FROM usage_5m WHERE bucket < ?", at - BUCKET_RETENTION_MS);
        this.sql.exec("DELETE FROM usage_1d WHERE bucket < ?", at - DAILY_RETENTION_MS);
      }
    });
    if (metered) await this.checkAlerts(counters, at);
  }

  query(q: LogQuery): LogPage {
    const where: string[] = [];
    const args: SqlStorageValue[] = [];
    if (q.after !== undefined) where.push("seq > ?"), args.push(q.after);
    if (q.before !== undefined) where.push("seq < ?"), args.push(q.before);
    if (q.type) where.push("type = ?"), args.push(q.type);
    if (q.requestId) where.push("request_id = ?"), args.push(q.requestId);
    const limit = Math.min(Math.max(1, q.limit), MAX_PAGE);
    // After a cursor: the next ones. Otherwise: the newest ones, returned oldest first.
    const order = q.after !== undefined ? "ASC" : "DESC";
    const rows = this.sql
      .exec<Row>(`SELECT seq, data FROM entries ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seq ${order} LIMIT ?`, ...args, limit)
      .toArray();
    if (order === "DESC") rows.reverse();
    const items = rows.map((r) => ({ id: String(r.seq), ...withLegacyEntry(JSON.parse(r.data) as NewLogEntry) }) as LogEntry);
    const cursor = items.length ? items[items.length - 1]!.id : q.after !== undefined ? String(q.after) : this.lastId();
    return { items, ...(cursor ? { cursor } : {}) };
  }

  /** The metrics from `from` to `to` in steps of stepMs (a multiple of 5 minutes; a day or more reads the daily table). */
  series(appId: string, from: number, to: number, stepMs: number): MetricsSeries {
    const table = stepMs >= DAY_MS && stepMs % DAY_MS === 0 ? "usage_1d" : "usage_5m";
    const unit = table === "usage_1d" ? DAY_MS : BUCKET_MS;
    const start = from - (from % unit);
    const rows = this.sql
      .exec<Record<string, number>>(
        `SELECT (bucket / ?) * ? AS at, ${METRICS.map((m) => `sum("${m}") AS "${m}"`).join(", ")} FROM ${table} WHERE bucket >= ? AND bucket < ? GROUP BY bucket / ? ORDER BY at LIMIT ?`,
        stepMs,
        stepMs,
        start,
        to,
        stepMs,
        MAX_POINTS,
      )
      .toArray();
    const totals = zero();
    const points = rows.map((r) => {
      const p = { at: r.at } as MetricsPoint;
      for (const m of METRICS) {
        p[m] = r[m] ?? 0;
        totals[m] += p[m];
      }
      return p;
    });
    return { appId, from: start, to, stepMs, points, totals };
  }

  /** Remove the log, the counters and pending alerts (the app's data is deleted). */
  async clear(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    for (const table of ["entries", "usage_5m", "usage_1d", "alerts_sent", "deliveries"]) this.sql.exec(`DELETE FROM ${table}`);
  }

  // ---- alerts ----

  /**
   * The circuit breaker suspended or resumed the app: an alert entry in its log, and a call of the tenant's webhook
   * when it has one (the alarm reads the webhook, and drops the call when there is none).
   */
  async breakerAlert(event: BreakerAlertEvent, message: string): Promise<void> {
    const entry: NewLogEntry = { type: "alert", occurredAt: event.occurredAt, resource: "breaker", message, deployment: event.deployment, ...(event.suspension ? { suspension: event.suspension } : {}) };
    await this.append([entry], {}, { tenantId: event.tenantId, appId: event.appId }, event.occurredAt);
    this.sql.exec("INSERT INTO deliveries VALUES (?, ?, 0, ?, NULL)", event.id, JSON.stringify(event), Date.now());
    await this.ctx.storage.setAlarm(Date.now());
  }

  private async config(): Promise<WebhookConfig | null> {
    const tenantId = this.meta("tenant");
    if (tenantId === undefined) return null;
    if (!this.rules || Date.now() - this.rules.at > RULES_TTL_MS) this.rules = { at: Date.now(), config: await webhookConfig(this.env, tenantId) };
    return this.rules.config;
  }

  private async checkAlerts(counters: Counters, at: number): Promise<void> {
    const appId = this.meta("app");
    const tenantId = this.meta("tenant");
    if (appId === undefined || tenantId === undefined) return;
    let config: WebhookConfig | null;
    try {
      config = await this.config();
    } catch {
      return; // the rules are read again on the next flush
    }
    const rules = (config?.rules ?? []).filter((r) => (r.appId === undefined || r.appId === appId) && counters[r.metric]);
    let queued = false;
    for (const rule of rules) {
      const span = WINDOWS[rule.window];
      const windowStart = at - (at % span);
      if (this.sql.exec("SELECT 1 FROM alerts_sent WHERE rule = ? AND window_start = ?", rule.id, windowStart).toArray().length) continue;
      const value = this.total(rule.metric, windowStart, windowStart + span);
      if (value < rule.threshold) continue;
      const event: UsageAlertEvent = { id: crypto.randomUUID(), type: "usage.threshold", tenantId, appId, rule, windowStart, windowEnd: windowStart + span, value, occurredAt: Date.now() };
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("INSERT INTO alerts_sent VALUES (?, ?)", rule.id, windowStart);
        this.sql.exec("DELETE FROM alerts_sent WHERE window_start < ?", at - 2 * DAY_MS);
        this.sql.exec("INSERT INTO deliveries VALUES (?, ?, 0, ?, NULL)", event.id, JSON.stringify(event), Date.now());
      });
      queued = true;
    }
    if (queued) await this.ctx.storage.setAlarm(Date.now());
  }

  private total(metric: MetricName, from: number, to: number): number {
    const table = to - from >= DAY_MS ? "usage_1d" : "usage_5m";
    return this.sql.exec<{ v: number | null }>(`SELECT sum("${metric}") AS v FROM ${table} WHERE bucket >= ? AND bucket < ?`, from, to).one().v ?? 0;
  }

  override async alarm(): Promise<void> {
    const due = this.sql.exec<{ id: string; body: string; attempts: number }>("SELECT id, body, attempts FROM deliveries WHERE next_at <= ? ORDER BY next_at LIMIT 20", Date.now()).toArray();
    if (due.length) {
      this.rules = undefined; // deliver with the current URL and secret
      let config: WebhookConfig | null = null;
      try {
        config = await this.config();
      } catch {
        config = null;
      }
      for (const d of due) {
        // Calls queued before 0.2.0 go out with the current field names.
        const body = JSON.stringify(withLegacyEvent(JSON.parse(d.body) as WebhookEvent));
        const error = config ? await deliver(outboundFetch(this.env), config, d.id, body) : "no webhook is configured";
        if (error === undefined || !config) {
          this.sql.exec("DELETE FROM deliveries WHERE id = ?", d.id);
          continue;
        }
        const attempts = d.attempts + 1;
        if (attempts >= MAX_ATTEMPTS) {
          this.sql.exec("DELETE FROM deliveries WHERE id = ?", d.id);
          const event = JSON.parse(d.body) as WebhookEvent;
          console.warn(JSON.stringify({ rootstock: "error", tenantId: event.tenantId, appId: event.appId, message: "gave up on a " + event.type + " webhook after " + attempts + " attempts", cause: error }));
        } else {
          this.sql.exec("UPDATE deliveries SET attempts = ?, next_at = ?, last_error = ? WHERE id = ?", attempts, Date.now() + Math.min(RETRY_MS * 2 ** (attempts - 1), 3_600_000), error, d.id);
        }
      }
    }
    const next = this.sql.exec<{ t: number | null }>("SELECT min(next_at) AS t FROM deliveries").one().t;
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000));
  }

  private meta(key: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", key, value);
  }

  private lastId(): string | undefined {
    const seq = this.sql.exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM entries").one().seq;
    return seq === null ? undefined : String(seq);
  }
}

/** POST one webhook call; undefined when it was acknowledged, else why not. */
async function deliver(fetcher: typeof fetch, config: WebhookConfig, id: string, body: string): Promise<string | undefined> {
  const t = Math.floor(Date.now() / 1000);
  try {
    const res = await fetcher(config.url, {
      method: "POST",
      headers: { "content-type": "application/json", "rootstock-webhook-id": id, "rootstock-signature": `t=${t},v1=${await sign(config.secret, t + "." + body)}` },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    await res.body?.cancel();
    return res.ok ? undefined : "status " + res.status;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
