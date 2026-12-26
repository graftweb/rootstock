import { DurableObject } from "cloudflare:workers";
import { RootstockError, type BlobConditional, type BlobMeta } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { contentId, contentStore, newContentRef } from "./content.js";
import { byteLength, checkKey } from "./names.js";
import { capture, unwrap, type Result } from "./result.js";
import { shardName, shardOf } from "./shards.js";
import { bookmark, restore } from "./pitr.js";

/*
 * KvObject: the storage of a KV namespace or of a blob store's metadata; an instance only ever
 * serves one of the two. A namespace is split by key over SHARDS instances (shards.ts); the
 * instance at the namespace's own name, the base, holds its settings (a shared resource's quota)
 * and the rows written before namespaces were split, which it moves to the shards. Values and
 * metadata live in SQLite storage; blob contents live in BLOBS under random content ids.
 * purge() empties an instance; its blob contents are collected by the alarm.
 *
 * KV is documented as eventually consistent, last write wins, without compare-and-swap. Each shard
 * is strongly consistent; the bindings add a short read cache per isolate (shards.ts).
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

/** A KV row as it moves from the base to a shard. */
export interface KvRow {
  key: string;
  value: ArrayBuffer;
  metadata: string | null;
  expiration: number | null;
}

export interface KvScanItem {
  name: string;
  expiration?: number;
  metadata?: unknown;
}

/** A blob list entry: an object, or a common prefix (with a delimiter); `pos` is where the next page starts after it. */
export type BlobScanItem = { pos: string; object: BlobMeta } | { pos: string; prefix: string };

/** Rows moved per step from the base to the shards: about this many bytes, or ROWS rows. */
const MOVE_BYTES = 4 * 1024 * 1024;
const MOVE_ROWS = 500;

export class KvObject extends DurableObject<PlatformEnv> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: PlatformEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.schema();
  }

  private schema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value BLOB, chunks INTEGER NOT NULL, size INTEGER NOT NULL,
        metadata TEXT, expiration INTEGER);
      CREATE INDEX IF NOT EXISTS kv_expiration ON kv (expiration) WHERE expiration IS NOT NULL;
      CREATE TABLE IF NOT EXISTS kv_chunks (key TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (key, n));
      CREATE TABLE IF NOT EXISTS blobs (key TEXT PRIMARY KEY, size INTEGER NOT NULL, etag TEXT NOT NULL, uploaded INTEGER NOT NULL,
        content_type TEXT, meta TEXT, content TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS blob_pending (content TEXT PRIMARY KEY, created INTEGER NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS blob_doomed (content TEXT PRIMARY KEY, delete_after INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  /** Moves of rows from the base to the shards run one at a time (release and the alarm). */
  private moving: Promise<unknown> = Promise.resolve();
  /** A point-in-time bookmark: now, or at a past time (pitr.ts). Only KV instances are restored. */
  bookmark(at?: number): Promise<Result<string>> {
    return bookmark(this.ctx.storage, at);
  }

  restore(to: string): Promise<Result<void>> {
    return restore(this.ctx, to);
  }

  /**
   * Delete every entry, blob and reservation. Blob contents are deleted from BLOBS by the alarm,
   * in batches; once none is left the instance's storage is removed. Resolves to the contents
   * still to delete.
   */
  purge(): Promise<Result<{ contents: number }>> {
    return capture(async () => {
      this.ctx.storage.transactionSync(() => {
        for (const table of ["blobs", "blob_pending"]) {
          for (const { content } of this.sql.exec<{ content: string }>(`SELECT content FROM ${table}`).toArray()) this.doom(content, 0);
        }
        for (const table of ["kv", "kv_chunks", "blobs", "blob_pending"]) this.sql.exec(`DELETE FROM ${table}`);
        // Contents replaced or deleted shortly before have no reads left to wait for.
        this.sql.exec("UPDATE blob_doomed SET delete_after = min(delete_after, ?)", Date.now());
      });
      const contents = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM blob_doomed").one().n;
      if (contents === 0) {
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        this.schema();
      } else {
        await this.ctx.storage.setAlarm(Date.now());
      }
      return { contents };
    });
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

  /** Resolves to this instance's bytes after the write. `quota`: what this instance may hold. */
  kvPut(key: string, value: ArrayBuffer, options: { ttlSeconds?: number; metadata?: unknown }, quota: number | null): Promise<Result<number>> {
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
        this.kvInsert(key, value, size, metadata, expiration);
      });
      if (expiration !== null) await this.wakeAt(expiration);
      return this.kvBytes();
    });
  }

  /** Import: entries as exported (expiration in epoch ms); expired ones are skipped. No quota applies. */
  kvImport(entries: { key: string; value: ArrayBuffer; metadata: unknown; expiration: number | null }[]): Promise<Result<number>> {
    return capture(async () => {
      const now = Date.now();
      let n = 0;
      let wake: number | null = null;
      this.ctx.storage.transactionSync(() => {
        for (const e of entries) {
          checkKey(e.key, KV_LIMITS.keyBytes);
          if (e.expiration !== null && e.expiration <= now) continue;
          const metadata = e.metadata === null || e.metadata === undefined ? null : JSON.stringify(e.metadata);
          const size = e.value.byteLength + byteLength(e.key) + (metadata === null ? 0 : byteLength(metadata));
          this.kvRemove(e.key);
          this.kvInsert(e.key, e.value, size, metadata, e.expiration);
          if (e.expiration !== null) wake = Math.min(wake ?? e.expiration, e.expiration);
          n++;
        }
      });
      if (wake !== null) await this.wakeAt(wake);
      return n;
    });
  }

  /** Resolves to this instance's bytes after the delete. */
  kvDelete(key: string): Promise<Result<number>> {
    return capture(() => {
      checkKey(key, KV_LIMITS.keyBytes);
      this.ctx.storage.transactionSync(() => this.kvRemove(key));
      return this.kvBytes();
    });
  }

  /** Keys after `after` (not a cursor: the merge across shards in shards.ts makes cursors). */
  kvScan(prefix: string, after: string, limit: number): Promise<Result<{ keys: KvScanItem[]; more: boolean }>> {
    return capture(() => {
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
      return {
        keys: rows.slice(0, limit).map((r) => ({
          name: r.key,
          ...(r.expiration !== null ? { expiration: Math.floor(r.expiration / 1000) } : {}),
          ...(r.metadata !== null ? { metadata: JSON.parse(r.metadata) } : {}),
        })),
        more: rows.length > limit,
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

  private kvInsert(key: string, value: ArrayBuffer, size: number, metadata: string | null, expiration: number | null): void {
    if (value.byteLength <= CHUNK) {
      this.sql.exec("INSERT INTO kv VALUES (?, ?, 0, ?, ?, ?)", key, value, size, metadata, expiration);
      return;
    }
    const chunks = Math.ceil(value.byteLength / CHUNK);
    this.sql.exec("INSERT INTO kv VALUES (?, NULL, ?, ?, ?, ?)", key, chunks, size, metadata, expiration);
    for (let n = 0; n < chunks; n++) this.sql.exec("INSERT INTO kv_chunks VALUES (?, ?, ?)", key, n, value.slice(n * CHUNK, (n + 1) * CHUNK));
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
   * Reserve a content in the tenant's space for a new object. `size` is known for byte bodies;
   * for streams it is checked again at commit.
   */
  blobReserve(key: string, size: number | null, quota: number | null, tenantId: string): Promise<Result<string>> {
    return capture(async () => {
      checkKey(key, BLOB_LIMITS.keyBytes);
      if (quota !== null) {
        const used = this.blobBytes();
        if (used >= quota || (size !== null && used - (this.blobRow(key)?.meta.size ?? 0) + size > quota)) {
          throw new RootstockError("E_QUOTA", "the blob store is over its quota", { bytes: used, quota });
        }
      }
      const content = newContentRef(tenantId);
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
  ): Promise<Result<{ meta: BlobMeta; bytes: number } | null>> {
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
      const etag = contentId(content);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM blob_pending WHERE content = ?", content);
        if (current) this.doom(current.content, DOOM_DELAY_MS);
        this.sql.exec(
          "INSERT OR REPLACE INTO blobs VALUES (?, ?, ?, ?, ?, ?, ?)",
          key,
          size,
          etag,
          uploaded,
          options.contentType ?? null,
          meta,
          content,
        );
      });
      if (current) await this.wakeAt(Date.now() + DOOM_DELAY_MS);
      return { meta: blobMeta({ key, size, etag, uploaded, content_type: options.contentType ?? null, meta }), bytes: this.blobBytes() };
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

  /** Resolves to this instance's bytes after the delete. */
  blobDelete(keys: string[]): Promise<Result<number>> {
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
      return this.blobBytes();
    });
  }

  /** Objects and common prefixes after `after`, in key order (cursors are made by shards.ts). */
  blobScan(prefix: string, after: string, limit: number, delimiter: string | undefined): Promise<Result<{ items: BlobScanItem[]; more: boolean }>> {
    return capture(() => {
      const items: BlobScanItem[] = [];
      let more = false;
      // With a delimiter, keys under a common prefix collapse into one entry; skip past them.
      while (items.length < limit) {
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
        for (; i < rows.length && items.length < limit; i++) {
          const row = rows[i]!;
          const rest = row.key.slice(prefix.length);
          const cut = delimiter ? rest.indexOf(delimiter) : -1;
          if (cut >= 0) {
            const common = prefix + rest.slice(0, cut + 1);
            after = common + "\u{10FFFF}";
            items.push({ pos: after, prefix: common });
          } else {
            after = row.key;
            items.push({ pos: after, object: blobMeta(row) });
          }
        }
        if (i < rows.length || rows.length > limit) {
          more = true;
          break;
        }
      }
      if (!more && items.length >= limit) {
        more = this.sql.exec("SELECT 1 FROM blobs WHERE key > ? AND substr(key, 1, ?) = ? LIMIT 1", after, prefix.length, prefix).toArray().length > 0;
      }
      return { items, more };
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

  // ---- Shards: rows moving in ----

  /** Take over rows from the base; a key this shard already has keeps its newer value. */
  kvAdopt(rows: KvRow[]): Promise<Result<void>> {
    return capture(async () => {
      const now = Date.now();
      let wake: number | null = null;
      this.ctx.storage.transactionSync(() => {
        for (const r of rows) {
          if ((r.expiration !== null && r.expiration <= now) || this.sql.exec("SELECT 1 FROM kv WHERE key = ?", r.key).toArray().length > 0) continue;
          this.kvInsert(r.key, r.value, r.value.byteLength + byteLength(r.key) + (r.metadata === null ? 0 : byteLength(r.metadata)), r.metadata, r.expiration);
          if (r.expiration !== null) wake = Math.min(wake ?? r.expiration, r.expiration);
        }
      });
      if (wake !== null) await this.wakeAt(wake);
    });
  }

  /** Take over blob records from the base; when this shard already has the key, the moved content is collected. */
  blobAdopt(rows: BlobRow[]): Promise<Result<void>> {
    return capture(async () => {
      let doomed = false;
      this.ctx.storage.transactionSync(() => {
        for (const r of rows) {
          if (this.blobRow(r.key)) {
            this.doom(r.content, DOOM_DELAY_MS);
            doomed = true;
            continue;
          }
          this.sql.exec("INSERT INTO blobs VALUES (?, ?, ?, ?, ?, ?, ?)", r.key, r.size, r.etag, r.uploaded, r.content_type, r.meta, r.content);
        }
      });
      if (doomed) await this.wakeAt(Date.now() + DOOM_DELAY_MS);
    });
  }

  // ---- Base: settings and rows from before the split ----

  /**
   * Whether the base still holds rows from before the split. `name` is the namespace's own name
   * (the base cannot read it from its id); the move to the shards runs on the alarm.
   */
  legacy(name: string): Promise<Result<boolean>> {
    return capture(async () => {
      if (this.config("name") === undefined) this.setConfig("name", name);
      const remaining = this.hasLegacy();
      if (remaining) await this.wakeAt(Date.now());
      return remaining;
    });
  }

  /** Move one key from the base to its shard now, so that the caller's next step sees it there. */
  release(type: "kv" | "blob", key: string): Promise<Result<void>> {
    return capture(async () => {
      const table = type === "kv" ? "kv" : "blobs";
      if (this.sql.exec(`SELECT 1 FROM ${table} WHERE key = ?`, key).toArray().length === 0) return;
      await this.locked(() => this.move(type, [key]));
    });
  }

  /** Move one step of rows to the shards; resolves to whether rows remain. */
  moveLegacy(): Promise<Result<boolean>> {
    return capture(() => this.locked(() => this.moveStep()));
  }

  /** A shared resource's quota in bytes; undefined for the default. */
  getQuota(): Promise<Result<number | undefined>> {
    return capture(() => {
      const value = this.config("quota");
      return value === undefined ? undefined : Number(value);
    });
  }

  setQuota(quota: number | null): Promise<Result<void>> {
    return capture(() => {
      if (quota === null) this.sql.exec("DELETE FROM config WHERE key = 'quota'");
      else this.setConfig("quota", String(quota));
    });
  }

  /** Delete every key or object (contents are collected), and the settings. Resolves to how many went. */
  clear(): Promise<Result<number>> {
    return capture(async () => {
      let n = 0;
      this.ctx.storage.transactionSync(() => {
        n = this.sql.exec<{ n: number }>("SELECT (SELECT count(*) FROM kv) + (SELECT count(*) FROM blobs) AS n").one().n;
        this.sql.exec("DELETE FROM kv");
        this.sql.exec("DELETE FROM kv_chunks");
        this.sql.exec("INSERT OR REPLACE INTO blob_doomed SELECT content, ? FROM blobs", Date.now() + DOOM_DELAY_MS);
        this.sql.exec("DELETE FROM blobs");
        this.sql.exec("DELETE FROM config WHERE key = 'quota'");
      });
      await this.wakeAt(Date.now() + DOOM_DELAY_MS);
      return n;
    });
  }

  private hasLegacy(): boolean {
    return this.sql.exec("SELECT 1 FROM kv UNION ALL SELECT 1 FROM blobs LIMIT 1").toArray().length > 0;
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.moving.then(fn, fn);
    this.moving = run.catch(() => {});
    return run;
  }

  private async moveStep(): Promise<boolean> {
    for (const type of ["kv", "blob"] as const) {
      const table = type === "kv" ? "kv" : "blobs";
      const rows = this.sql.exec<{ key: string; size: number }>(`SELECT key, size FROM ${table} ORDER BY key LIMIT ?`, MOVE_ROWS).toArray();
      if (rows.length === 0) continue;
      const keys: string[] = [];
      let bytes = 0;
      for (const r of rows) {
        if (keys.length > 0 && bytes + r.size > MOVE_BYTES && type === "kv") break;
        keys.push(r.key);
        bytes += r.size;
      }
      await this.move(type, keys);
      return this.hasLegacy();
    }
    return false;
  }

  /** Copy rows to their shards, then delete them here. Runs under the lock. */
  private async move(type: "kv" | "blob", keys: string[]): Promise<void> {
    const name = this.config("name");
    if (name === undefined) throw new RootstockError("E_INTERNAL", "the namespace's name is not known yet");
    const byShard = new Map<number, string[]>();
    for (const key of keys) {
      const i = shardOf(key);
      byShard.set(i, [...(byShard.get(i) ?? []), key]);
    }
    const kv = typedKv(this.env.KV);
    await Promise.all(
      [...byShard].map(async ([i, group]) => {
        const shard = kv.get(kv.idFromName(shardName(name, i)));
        if (type === "kv") {
          const rows = group.flatMap((key) => {
            const row = this.sql.exec<{ value: ArrayBuffer | null; chunks: number; metadata: string | null; expiration: number | null }>("SELECT value, chunks, metadata, expiration FROM kv WHERE key = ?", key).toArray()[0];
            return row ? [{ key, value: this.kvValue(key, row), metadata: row.metadata, expiration: row.expiration }] : [];
          });
          unwrap(await shard.kvAdopt(rows));
        } else {
          unwrap(await shard.blobAdopt(group.flatMap((key) => this.sql.exec<BlobRow>("SELECT * FROM blobs WHERE key = ?", key).toArray())));
        }
      }),
    );
    this.ctx.storage.transactionSync(() => {
      for (const key of keys) {
        if (type === "kv") this.kvRemove(key);
        else this.sql.exec("DELETE FROM blobs WHERE key = ?", key);
      }
    });
  }

  private config(key: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM config WHERE key = ?", key).toArray()[0]?.value;
  }

  private setConfig(key: string, value: string): void {
    this.sql.exec("INSERT OR REPLACE INTO config VALUES (?, ?)", key, value);
  }

  // ---- Housekeeping ----

  override async alarm(): Promise<void> {
    if (this.config("name") !== undefined && this.hasLegacy()) {
      // A step at a time, so that release() calls get their turn in between.
      for (let step = 0; step < 50 && (await this.locked(() => this.moveStep())); step++);
    }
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
    if (this.config("name") !== undefined && this.hasLegacy()) next.push(now);
    if (next.length > 0) await this.ctx.storage.setAlarm(Math.max(Math.min(...next), now + 1000));
    else if (this.empty()) await this.ctx.storage.deleteAll().then(() => this.schema());
  }

  /** Nothing stored, not even settings (a base's quota): the storage can go. */
  private empty(): boolean {
    return ["kv", "blobs", "blob_pending", "blob_doomed", "config"].every((table) => this.sql.exec(`SELECT 1 FROM ${table} LIMIT 1`).toArray().length === 0);
  }

  private async wakeAt(time: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > time) await this.ctx.storage.setAlarm(time);
  }
}

function typedKv(ns: DurableObjectNamespace): DurableObjectNamespace<KvObject> {
  return ns as unknown as DurableObjectNamespace<KvObject>;
}

export interface BlobRow {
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

export function clampLimit(limit: number | undefined, max: number): number {
  if (limit === undefined) return max;
  if (!Number.isInteger(limit) || limit < 1) throw new RootstockError("E_INVALID_REQUEST", "limit must be a positive integer");
  return Math.min(limit, max);
}

export function encodeCursor(key: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(key))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeCursor(cursor: string): string {
  try {
    const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    throw new RootstockError("E_INVALID_REQUEST", "invalid cursor");
  }
}

