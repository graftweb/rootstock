import { DurableObject } from "cloudflare:workers";
import { RootstockError, type BlobConditional, type BlobMeta } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { contentStore } from "./content.js";
import { byteLength, checkKey } from "./names.js";
import { capture, type Result } from "./result.js";

/*
 * KvObject: one instance per KV binding (or shared KV name), and one per blob binding (or shared
 * blob name) for its metadata; an instance only ever serves one of the two. Values and metadata
 * live in the object's SQLite storage; blob contents live in BLOBS under random content ids.
 *
 * KV is documented as eventually consistent, last write wins, without compare-and-swap. This
 * implementation happens to be strongly consistent; apps must not rely on it.
 */

export const KV_LIMITS = {
  keyBytes: 512,
  valueBytes: 25 * 1024 * 1024,
  metadataBytes: 1024,
  minTtlSeconds: 60,
  listLimit: 1000,
} as const;

export const BLOB_LIMITS = {
  keyBytes: 1024,
  metaBytes: 2048,
  listLimit: 1000,
} as const;

/** SQLite rows in Durable Objects hold at most 2 MB, so larger values are split. */
const CHUNK = 1024 * 1024;
/** Old blob contents are deleted after this delay, so reads already started can finish. */
const DOOM_DELAY_MS = 60_000;
/** A reserved content id that was never committed is collected after this long. */
const PENDING_TTL_MS = 60 * 60_000;

export interface KvEntry {
  value: ArrayBuffer;
  metadata: unknown;
}

export interface KvUsage {
  bytes: number;
  keys: number;
}

export interface BlobRecord {
  meta: BlobMeta;
  content: string;
}

export class KvObject extends DurableObject<PlatformEnv> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: PlatformEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value BLOB, chunks INTEGER NOT NULL, size INTEGER NOT NULL,
        metadata TEXT, expiration INTEGER);
      CREATE INDEX IF NOT EXISTS kv_expiration ON kv (expiration) WHERE expiration IS NOT NULL;
      CREATE TABLE IF NOT EXISTS kv_chunks (key TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (key, n));
      CREATE TABLE IF NOT EXISTS blobs (key TEXT PRIMARY KEY, size INTEGER NOT NULL, etag TEXT NOT NULL, uploaded INTEGER NOT NULL,
        content_type TEXT, meta TEXT, content TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS blob_pending (content TEXT PRIMARY KEY, created INTEGER NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS blob_doomed (content TEXT PRIMARY KEY, delete_after INTEGER NOT NULL);
    `);
  }

  // ---- KV ----

  kvGet(key: string): Promise<Result<KvEntry | null>> {
    return capture(() => {
      checkKey(key, KV_LIMITS.keyBytes);
      const row = this.sql
        .exec<{ value: ArrayBuffer | null; chunks: number; metadata: string | null; expiration: number | null }>(
          "SELECT value, chunks, metadata, expiration FROM kv WHERE key = ?",
          key,
        )
        .toArray()[0];
      if (!row) return null;
      if (row.expiration !== null && row.expiration <= Date.now()) {
        this.kvRemove(key);
        return null;
      }
      return { value: this.kvValue(key, row), metadata: row.metadata === null ? null : JSON.parse(row.metadata) };
    });
  }

  kvPut(key: string, value: ArrayBuffer, options: { ttlSeconds?: number; metadata?: unknown }, quota: number | null): Promise<Result<void>> {
    return capture(async () => {
      checkKey(key, KV_LIMITS.keyBytes);
      if (!(value instanceof ArrayBuffer)) throw new RootstockError("E_INVALID_REQUEST", "a KV value must be bytes");
      if (value.byteLength > KV_LIMITS.valueBytes) {
        throw new RootstockError("E_PAYLOAD_TOO_LARGE", `a KV value is at most ${KV_LIMITS.valueBytes} bytes`, { maxBytes: KV_LIMITS.valueBytes });
      }
      const metadata = options.metadata === undefined ? null : JSON.stringify(options.metadata);
      if (metadata !== null && new TextEncoder().encode(metadata).byteLength > KV_LIMITS.metadataBytes) {
        throw new RootstockError("E_PAYLOAD_TOO_LARGE", `KV metadata is at most ${KV_LIMITS.metadataBytes} bytes as JSON`, { maxBytes: KV_LIMITS.metadataBytes });
      }
      let expiration: number | null = null;
      if (options.ttlSeconds !== undefined) {
        if (!Number.isFinite(options.ttlSeconds) || options.ttlSeconds < KV_LIMITS.minTtlSeconds) {
          throw new RootstockError("E_INVALID_REQUEST", `ttlSeconds must be at least ${KV_LIMITS.minTtlSeconds}`);
        }
        expiration = Date.now() + Math.floor(options.ttlSeconds * 1000);
      }
      const size = value.byteLength + byteLength(key) + (metadata === null ? 0 : byteLength(metadata));
      if (quota !== null) {
        const used = this.kvBytes() - this.kvSizeOf(key);
        if (used + size > quota) throw new RootstockError("E_QUOTA", "the KV namespace is over its quota", { bytes: used, quota });
      }
      this.ctx.storage.transactionSync(() => {
        this.kvRemove(key);
        if (value.byteLength <= CHUNK) {
          this.sql.exec("INSERT INTO kv VALUES (?, ?, 0, ?, ?, ?)", key, value, size, metadata, expiration);
        } else {
          const chunks = Math.ceil(value.byteLength / CHUNK);
          this.sql.exec("INSERT INTO kv VALUES (?, NULL, ?, ?, ?, ?)", key, chunks, size, metadata, expiration);
          for (let n = 0; n < chunks; n++) {
            this.sql.exec("INSERT INTO kv_chunks VALUES (?, ?, ?)", key, n, value.slice(n * CHUNK, (n + 1) * CHUNK));
          }
        }
      });
      if (expiration !== null) await this.wakeAt(expiration);
    });
  }

  kvDelete(key: string): Promise<Result<void>> {
    return capture(() => {
      checkKey(key, KV_LIMITS.keyBytes);
      this.ctx.storage.transactionSync(() => this.kvRemove(key));
    });
  }

  kvList(options: { prefix?: string; cursor?: string; limit?: number }): Promise<Result<{ keys: { name: string; expiration?: number; metadata?: unknown }[]; list_complete: boolean; cursor?: string }>> {
    return capture(() => {
      const limit = clampLimit(options.limit, KV_LIMITS.listLimit);
      const prefix = options.prefix ?? "";
      const after = options.cursor ? decodeCursor(options.cursor) : "";
      const rows = this.sql
        .exec<{ key: string; metadata: string | null; expiration: number | null }>(
          "SELECT key, metadata, expiration FROM kv WHERE key > ? AND substr(key, 1, ?) = ? AND (expiration IS NULL OR expiration > ?) ORDER BY key LIMIT ?",
          after,
          prefix.length,
          prefix,
          Date.now(),
          limit + 1,
        )
        .toArray();
      const more = rows.length > limit;
      const page = rows.slice(0, limit);
      return {
        keys: page.map((r) => ({
          name: r.key,
          ...(r.expiration !== null ? { expiration: Math.floor(r.expiration / 1000) } : {}),
          ...(r.metadata !== null ? { metadata: JSON.parse(r.metadata) } : {}),
        })),
        list_complete: !more,
        ...(more ? { cursor: encodeCursor(page[page.length - 1]!.key) } : {}),
      };
    });
  }

  kvUsage(): Promise<Result<KvUsage>> {
    return capture(() => {
      const row = this.sql.exec<{ bytes: number | null; keys: number }>("SELECT sum(size) AS bytes, count(*) AS keys FROM kv").one();
      return { bytes: row.bytes ?? 0, keys: row.keys };
    });
  }

  /** Export: entries after `after`, values included. */
  kvPage(after: string, limit: number): Promise<Result<{ entries: { key: string; value: ArrayBuffer; metadata: unknown; expiration: number | null }[]; next?: string }>> {
    return capture(() => {
      const rows = this.sql
        .exec<{ key: string; value: ArrayBuffer | null; chunks: number; metadata: string | null; expiration: number | null }>(
          "SELECT key, value, chunks, metadata, expiration FROM kv WHERE key > ? AND (expiration IS NULL OR expiration > ?) ORDER BY key LIMIT ?",
          after,
          Date.now(),
          limit,
        )
        .toArray();
      return {
        entries: rows.map((r) => ({ key: r.key, value: this.kvValue(r.key, r), metadata: r.metadata === null ? null : JSON.parse(r.metadata), expiration: r.expiration })),
        ...(rows.length === limit ? { next: rows[rows.length - 1]!.key } : {}),
      };
    });
  }

  private kvValue(key: string, row: { value: ArrayBuffer | null; chunks: number }): ArrayBuffer {
    if (row.chunks === 0) return row.value ?? new ArrayBuffer(0);
    const parts = this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM kv_chunks WHERE key = ? ORDER BY n", key).toArray();
    const total = parts.reduce((n, p) => n + p.data.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(new Uint8Array(p.data), offset);
      offset += p.data.byteLength;
    }
    return out.buffer;
  }

  private kvRemove(key: string): void {
    this.sql.exec("DELETE FROM kv WHERE key = ?", key);
    this.sql.exec("DELETE FROM kv_chunks WHERE key = ?", key);
  }

  private kvBytes(): number {
    return this.sql.exec<{ bytes: number | null }>("SELECT sum(size) AS bytes FROM kv").one().bytes ?? 0;
  }

  private kvSizeOf(key: string): number {
    return this.sql.exec<{ size: number }>("SELECT size FROM kv WHERE key = ?", key).toArray()[0]?.size ?? 0;
  }

  // ---- Blob metadata ----

  blobHead(key: string): Promise<Result<BlobRecord | null>> {
    return capture(() => {
      checkKey(key, BLOB_LIMITS.keyBytes);
      return this.blobRow(key) ?? null;
    });
  }

  /**
   * Reserve a content id for a new object. `size` is known for byte bodies; for streams it is
   * checked again at commit.
   */
  blobReserve(key: string, size: number | null, quota: number | null): Promise<Result<string>> {
    return capture(async () => {
      checkKey(key, BLOB_LIMITS.keyBytes);
      if (quota !== null) {
        const used = this.blobBytes();
        if (used >= quota || (size !== null && used - (this.blobRow(key)?.meta.size ?? 0) + size > quota)) {
          throw new RootstockError("E_QUOTA", "the blob store is over its quota", { bytes: used, quota });
        }
      }
      const content = randomId();
      this.sql.exec("INSERT INTO blob_pending VALUES (?, ?, ?)", content, Date.now(), size ?? 0);
      await this.wakeAt(Date.now() + PENDING_TTL_MS);
      return content;
    });
  }

  /**
   * Make a written content the object's value, if onlyIf still holds and the quota allows.
   * Resolves to null when onlyIf fails; the new content is then collected.
   */
  blobCommit(
    key: string,
    content: string,
    size: number,
    options: { contentType?: string; meta?: Record<string, string>; onlyIf?: BlobConditional },
    quota: number | null,
  ): Promise<Result<BlobMeta | null>> {
    return capture(async () => {
      const meta = options.meta === undefined ? null : JSON.stringify(options.meta);
      if (meta !== null && new TextEncoder().encode(meta).byteLength > BLOB_LIMITS.metaBytes) {
        this.doom(content, 0);
        throw new RootstockError("E_PAYLOAD_TOO_LARGE", `blob metadata is at most ${BLOB_LIMITS.metaBytes} bytes as JSON`);
      }
      const current = this.blobRow(key);
      if (!conditionHolds(options.onlyIf, current?.meta)) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("DELETE FROM blob_pending WHERE content = ?", content);
          this.doom(content, 0);
        });
        await this.wakeAt(Date.now());
        return null;
      }
      if (quota !== null) {
        const used = this.blobBytes() - (current?.meta.size ?? 0);
        if (used + size > quota) {
          this.ctx.storage.transactionSync(() => {
            this.sql.exec("DELETE FROM blob_pending WHERE content = ?", content);
            this.doom(content, 0);
          });
          await this.wakeAt(Date.now());
          throw new RootstockError("E_QUOTA", "the blob store is over its quota", { bytes: used, quota });
        }
      }
      const uploaded = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM blob_pending WHERE content = ?", content);
        if (current) this.doom(current.content, DOOM_DELAY_MS);
        this.sql.exec(
          "INSERT OR REPLACE INTO blobs VALUES (?, ?, ?, ?, ?, ?, ?)",
          key,
          size,
          content,
          uploaded,
          options.contentType ?? null,
          meta,
          content,
        );
      });
      if (current) await this.wakeAt(Date.now() + DOOM_DELAY_MS);
      return blobMeta({ key, size, etag: content, uploaded, content_type: options.contentType ?? null, meta });
    });
  }

  /** A failed upload: forget the reservation and collect whatever was written. */
  blobAbort(content: string): Promise<Result<void>> {
    return capture(async () => {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM blob_pending WHERE content = ?", content);
        this.doom(content, 0);
      });
      await this.wakeAt(Date.now());
    });
  }

  blobDelete(keys: string[]): Promise<Result<void>> {
    return capture(async () => {
      for (const key of keys) checkKey(key, BLOB_LIMITS.keyBytes);
      let any = false;
      this.ctx.storage.transactionSync(() => {
        for (const key of keys) {
          const row = this.blobRow(key);
          if (!row) continue;
          this.sql.exec("DELETE FROM blobs WHERE key = ?", key);
          this.doom(row.content, DOOM_DELAY_MS);
          any = true;
        }
      });
      if (any) await this.wakeAt(Date.now() + DOOM_DELAY_MS);
    });
  }

  blobList(options: { prefix?: string; cursor?: string; limit?: number; delimiter?: string }): Promise<Result<{ objects: BlobMeta[]; prefixes: string[]; truncated: boolean; cursor?: string }>> {
    return capture(() => {
      if (options.delimiter !== undefined && options.delimiter !== "/") throw new RootstockError("E_INVALID_REQUEST", 'the only delimiter is "/"');
      const limit = clampLimit(options.limit, BLOB_LIMITS.listLimit);
      const prefix = options.prefix ?? "";
      let after = options.cursor ? decodeCursor(options.cursor) : "";
      const objects: BlobMeta[] = [];
      const prefixes: string[] = [];
      let last = "";
      let more = false;
      // With a delimiter, keys under a common prefix collapse into one entry; skip past them.
      while (objects.length + prefixes.length < limit) {
        const rows = this.sql
          .exec<BlobRow>(
            "SELECT * FROM blobs WHERE key > ? AND substr(key, 1, ?) = ? ORDER BY key LIMIT ?",
            after,
            prefix.length,
            prefix,
            limit + 1,
          )
          .toArray();
        if (rows.length === 0) break;
        let i = 0;
        for (; i < rows.length && objects.length + prefixes.length < limit; i++) {
          const row = rows[i]!;
          const rest = row.key.slice(prefix.length);
          const cut = options.delimiter ? rest.indexOf(options.delimiter) : -1;
          if (cut >= 0) {
            const common = prefix + rest.slice(0, cut + 1);
            prefixes.push(common);
            last = common + "\u{10FFFF}";
          } else {
            objects.push(blobMeta(row));
            last = row.key;
          }
          after = last;
        }
        if (i < rows.length || rows.length > limit) {
          more = true;
          break;
        }
      }
      if (!more && objects.length + prefixes.length >= limit) {
        more = this.sql.exec("SELECT 1 FROM blobs WHERE key > ? AND substr(key, 1, ?) = ? LIMIT 1", after, prefix.length, prefix).toArray().length > 0;
      }
      return { objects, prefixes, truncated: more, ...(more ? { cursor: encodeCursor(last) } : {}) };
    });
  }

  blobUsage(): Promise<Result<{ bytes: number; objects: number }>> {
    return capture(() => {
      const row = this.sql.exec<{ bytes: number | null; objects: number }>("SELECT sum(size) AS bytes, count(*) AS objects FROM blobs").one();
      return { bytes: row.bytes ?? 0, objects: row.objects };
    });
  }

  /** Export: records after `after`. */
  blobPage(after: string, limit: number): Promise<Result<{ records: BlobRecord[]; next?: string }>> {
    return capture(() => {
      const rows = this.sql.exec<BlobRow>("SELECT * FROM blobs WHERE key > ? ORDER BY key LIMIT ?", after, limit).toArray();
      return {
        records: rows.map((r) => ({ meta: blobMeta(r), content: r.content })),
        ...(rows.length === limit ? { next: rows[rows.length - 1]!.key } : {}),
      };
    });
  }

  private blobRow(key: string): BlobRecord | undefined {
    const row = this.sql.exec<BlobRow>("SELECT * FROM blobs WHERE key = ?", key).toArray()[0];
    return row ? { meta: blobMeta(row), content: row.content } : undefined;
  }

  private blobBytes(): number {
    const stored = this.sql.exec<{ bytes: number | null }>("SELECT sum(size) AS bytes FROM blobs").one().bytes ?? 0;
    const pending = this.sql.exec<{ bytes: number | null }>("SELECT sum(size) AS bytes FROM blob_pending").one().bytes ?? 0;
    return stored + pending;
  }

  private doom(content: string, delayMs: number): void {
    this.sql.exec("INSERT OR REPLACE INTO blob_doomed VALUES (?, ?)", content, Date.now() + delayMs);
  }

  // ---- Housekeeping ----

  override async alarm(): Promise<void> {
    const now = Date.now();
    this.sql.exec("DELETE FROM kv_chunks WHERE key IN (SELECT key FROM kv WHERE expiration <= ?)", now);
    this.sql.exec("DELETE FROM kv WHERE expiration <= ?", now);
    this.ctx.storage.transactionSync(() => {
      for (const { content } of this.sql.exec<{ content: string }>("SELECT content FROM blob_pending WHERE created <= ?", now - PENDING_TTL_MS).toArray()) {
        this.doom(content, 0);
      }
      this.sql.exec("DELETE FROM blob_pending WHERE created <= ?", now - PENDING_TTL_MS);
    });
    const doomed = this.sql.exec<{ content: string }>("SELECT content FROM blob_doomed WHERE delete_after <= ? LIMIT 1000", now).toArray().map((r) => r.content);
    if (doomed.length > 0) {
      await contentStore(this.env).delete(doomed);
      for (const content of doomed) this.sql.exec("DELETE FROM blob_doomed WHERE content = ?", content);
    }
    const next = [
      this.sql.exec<{ t: number | null }>("SELECT min(expiration) AS t FROM kv").one().t,
      this.sql.exec<{ t: number | null }>("SELECT min(delete_after) AS t FROM blob_doomed").one().t,
      ((t) => (t === null ? null : t + PENDING_TTL_MS))(this.sql.exec<{ t: number | null }>("SELECT min(created) AS t FROM blob_pending").one().t),
    ].filter((t): t is number => t !== null);
    if (next.length > 0) await this.ctx.storage.setAlarm(Math.max(Math.min(...next), now + 1000));
  }

  private async wakeAt(time: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > time) await this.ctx.storage.setAlarm(time);
  }
}

interface BlobRow {
  key: string;
  size: number;
  etag: string;
  uploaded: number;
  content_type: string | null;
  meta: string | null;
  content: string;
  [column: string]: SqlStorageValue;
}

function blobMeta(row: { key: string; size: number; etag: string; uploaded: number; content_type: string | null; meta: string | null }): BlobMeta {
  return {
    key: row.key,
    size: row.size,
    etag: row.etag,
    uploaded: row.uploaded,
    ...(row.content_type !== null ? { contentType: row.content_type } : {}),
    ...(row.meta !== null ? { meta: JSON.parse(row.meta) as Record<string, string> } : {}),
  };
}

/** R2's conditional semantics; "*" matches any existing object. */
export function conditionHolds(onlyIf: BlobConditional | undefined, current: BlobMeta | undefined): boolean {
  if (!onlyIf) return true;
  if (onlyIf.etagMatches !== undefined) {
    if (!current || (onlyIf.etagMatches !== "*" && onlyIf.etagMatches !== current.etag)) return false;
  }
  if (onlyIf.etagDoesNotMatch !== undefined && current) {
    if (onlyIf.etagDoesNotMatch === "*" || onlyIf.etagDoesNotMatch === current.etag) return false;
  }
  return true;
}

function clampLimit(limit: number | undefined, max: number): number {
  if (limit === undefined) return max;
  if (!Number.isInteger(limit) || limit < 1) throw new RootstockError("E_INVALID_REQUEST", "limit must be a positive integer");
  return Math.min(limit, max);
}

function encodeCursor(key: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(key))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): string {
  try {
    const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    throw new RootstockError("E_INVALID_REQUEST", "invalid cursor");
  }
}

function randomId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
