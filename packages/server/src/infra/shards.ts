import { RootstockError, type BlobConditional, type BlobMeta } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { contentStore } from "./content.js";
import { BLOB_LIMITS, clampLimit, conditionHolds, decodeCursor, encodeCursor, KV_LIMITS, type BlobRecord, type BlobScanItem, type KvEntry, type KvObject, type KvScanItem } from "./kv.js";
import { checkKey } from "./names.js";
import { unwrap } from "./result.js";

/*
 * A KV namespace or a blob store's metadata, split by key over SHARDS KvObjects so that one busy
 * namespace is not one busy object. The shard of a key is FNV-1a of its UTF-8 bytes modulo SHARDS;
 * changing SHARDS would need every namespace to be split again.
 *
 * The object at the namespace's own name, the base, holds the settings and the rows written before
 * namespaces were split. While it holds such rows, every key is released (moved to its shard)
 * before it is used, lists include the base, and the base's alarm moves the rest; afterwards the
 * base is asked again only every LEGACY_RECHECK_MS per isolate.
 *
 * Quotas: a shard checks a write against what it may hold, the namespace's quota less what the
 * other shards held when this isolate last asked (at most USAGE_MS ago, updated by this isolate's
 * own writes). Writes in other isolates at the same moment can go over the quota by what they add.
 *
 * KV reads are cached in the isolate for KV_CACHE_MS (values up to KV_CACHE_VALUE_BYTES, at most
 * KV_CACHE_BYTES in all); this isolate's own writes update the cache. KV stays documented as
 * eventually consistent. Blob metadata is not cached, so blobs keep R2's strong consistency.
 */

export const SHARDS = 16;
const LEGACY_RECHECK_MS = 60_000;
const USAGE_MS = 5000;
export const KV_CACHE_MS = 2000;
const KV_CACHE_VALUE_BYTES = 64 * 1024;
const KV_CACHE_BYTES = 16 * 1024 * 1024;

export function shardOf(key: string): number {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(key)) h = Math.imul(h ^ b, 0x01000193);
  return (h >>> 0) % SHARDS;
}

export function shardName(name: string, shard: number): string {
  return `${name}#${shard}`;
}

/** Code point order, the order of SQLite's BINARY collation on UTF-8 text. */
export function compareKeys(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

// ---- Isolate state ----

const legacyChecks = new Map<string, { remaining: boolean; at: number; pending?: Promise<boolean> }>();
const usages = new Map<string, { bytes: number[]; at: number[] }>();
const kvCache = new Map<string, { expires: number; entry: KvEntry | null; bytes: number }>();
let kvCacheBytes = 0;

function cacheGet(key: string): KvEntry | null | undefined {
  const hit = kvCache.get(key);
  if (!hit) return undefined;
  if (hit.expires <= Date.now()) {
    cacheDrop(key);
    return undefined;
  }
  return hit.entry;
}

function cacheDrop(key: string): void {
  const hit = kvCache.get(key);
  if (!hit) return;
  kvCache.delete(key);
  kvCacheBytes -= hit.bytes;
}

/** `expiration`: when the value's TTL ends, epoch ms. */
function cacheSet(key: string, entry: KvEntry | null, expiration: number | null = null): void {
  cacheDrop(key);
  const bytes = (entry?.value.byteLength ?? 0) + key.length * 2 + 64;
  if (entry && entry.value.byteLength > KV_CACHE_VALUE_BYTES) return;
  kvCache.set(key, { expires: Math.min(Date.now() + KV_CACHE_MS, expiration ?? Infinity), entry, bytes });
  kvCacheBytes += bytes;
  for (const [k] of kvCache) {
    if (kvCacheBytes <= KV_CACHE_BYTES) break;
    cacheDrop(k);
  }
}

// ---- The namespace ----

export type NamespaceType = "kv" | "blob";

export class Namespace {
  private readonly ns: DurableObjectNamespace<KvObject>;

  constructor(
    private readonly env: PlatformEnv,
    readonly type: NamespaceType,
    /** The namespace's own name (names.ts), also the base's. */
    readonly name: string,
  ) {
    this.ns = env.KV as unknown as DurableObjectNamespace<KvObject>;
  }

  base(): DurableObjectStub<KvObject> {
    return this.ns.get(this.ns.idFromName(this.name));
  }

  shard(i: number): DurableObjectStub<KvObject> {
    return this.ns.get(this.ns.idFromName(shardName(this.name, i)));
  }

  /** Whether the base still holds rows from before the split. */
  async legacy(): Promise<boolean> {
    const now = Date.now();
    const known = legacyChecks.get(this.name);
    if (known && !known.remaining && now - known.at < LEGACY_RECHECK_MS) return false;
    if (known?.remaining && now - known.at < 1000) return true;
    if (known?.pending) return known.pending;
    const pending = this.base()
      .legacy(this.name)
      .then((r) => {
        const remaining = unwrap(r);
        legacyChecks.set(this.name, { remaining, at: Date.now() });
        return remaining;
      });
    legacyChecks.set(this.name, { remaining: known?.remaining ?? true, at: known?.at ?? 0, pending });
    pending.catch(() => legacyChecks.delete(this.name));
    return pending;
  }

  /** The shard of a key, with the key moved there first while the base holds old rows. */
  async forKey(key: string): Promise<{ i: number; stub: DurableObjectStub<KvObject> }> {
    const i = shardOf(key);
    if (await this.legacy()) unwrap(await this.base().release(this.type, key));
    return { i, stub: this.shard(i) };
  }

  /** What shard i may hold under a quota for the whole namespace. */
  async budget(quota: number | null, i: number): Promise<number | null> {
    if (quota === null) return null;
    const bytes = await this.usageVector();
    const others = bytes.reduce((n, b, j) => (j === i ? n : n + b), 0);
    return Math.max(0, quota - others);
  }

  /** This isolate learned shard i's bytes from a write. */
  noteBytes(i: number, bytes: number): void {
    const u = usages.get(this.name);
    if (!u) return;
    u.bytes[i] = bytes;
    u.at[i] = Date.now();
  }

  /** Bytes per shard, the base last. */
  private async usageVector(): Promise<number[]> {
    const now = Date.now();
    let u = usages.get(this.name);
    if (!u) {
      u = { bytes: new Array(SHARDS + 1).fill(0), at: new Array(SHARDS + 1).fill(0) };
      usages.set(this.name, u);
      if (usages.size > 10_000) for (const [k] of usages) if (k !== this.name) { usages.delete(k); break; }
    }
    const legacy = await this.legacy();
    const stale = [...Array(SHARDS + 1).keys()].filter((i) => now - u.at[i]! >= USAGE_MS && (i < SHARDS || legacy));
    if (!legacy) u.bytes[SHARDS] = 0;
    await Promise.all(
      stale.map(async (i) => {
        const stub = i === SHARDS ? this.base() : this.shard(i);
        u.bytes[i] = this.type === "kv" ? unwrap(await stub.kvUsage()).bytes : unwrap(await stub.blobUsage()).bytes;
        u.at[i] = Date.now();
      }),
    );
    return u.bytes;
  }

  /** The stores to read in full (lists, usage, export): the shards, and the base while it holds old rows. */
  async all(): Promise<DurableObjectStub<KvObject>[]> {
    const shards = [...Array(SHARDS).keys()].map((i) => this.shard(i));
    return (await this.legacy()) ? [...shards, this.base()] : shards;
  }

  async usage(): Promise<{ bytes: number; objects: number }> {
    const parts = await Promise.all(
      (await this.all()).map(async (stub) => {
        if (this.type === "kv") {
          const u = unwrap(await stub.kvUsage());
          return { bytes: u.bytes, objects: u.keys };
        }
        return unwrap(await stub.blobUsage());
      }),
    );
    return parts.reduce((a, b) => ({ bytes: a.bytes + b.bytes, objects: a.objects + b.objects }), { bytes: 0, objects: 0 });
  }

  /** Move every old row to the shards (before an export reads the shards alone). */
  async settle(): Promise<void> {
    if (!(await this.legacy())) return;
    while (unwrap(await this.base().moveLegacy()));
    legacyChecks.set(this.name, { remaining: false, at: Date.now() });
  }

  /** The app's data is purged: every instance is emptied, its storage removed once its blob contents are collected. */
  async purge(): Promise<void> {
    await Promise.all([...[...Array(SHARDS).keys()].map((i) => this.shard(i)), this.base()].map(async (stub) => unwrap(await stub.purge())));
    usages.delete(this.name);
    legacyChecks.delete(this.name);
    for (const key of kvCache.keys()) if (key.startsWith(this.name + "\0")) cacheDrop(key);
  }

  /** Delete everything, the settings included. */
  async clear(): Promise<number> {
    const counts = await Promise.all([...[...Array(SHARDS).keys()].map((i) => this.shard(i)), this.base()].map(async (stub) => unwrap(await stub.clear())));
    usages.delete(this.name);
    for (const key of kvCache.keys()) if (key.startsWith(this.name + "\0")) cacheDrop(key);
    return counts.reduce((a, b) => a + b, 0);
  }

  // ---- KV ----

  async kvGet(key: string): Promise<KvEntry | null> {
    checkKey(key, KV_LIMITS.keyBytes);
    const cacheKey = this.name + "\0" + key;
    const hit = cacheGet(cacheKey);
    if (hit !== undefined) return hit;
    const { stub } = await this.forKey(key);
    const entry = unwrap(await stub.kvGet(key)) as KvEntry | null;
    cacheSet(cacheKey, entry);
    return entry;
  }

  async kvPut(key: string, value: ArrayBuffer, options: { ttlSeconds?: number; metadata?: unknown }, quota: number | null): Promise<void> {
    checkKey(key, KV_LIMITS.keyBytes);
    const { i, stub } = await this.forKey(key);
    const cacheKey = this.name + "\0" + key;
    cacheDrop(cacheKey);
    this.noteBytes(i, unwrap(await stub.kvPut(key, value, options, await this.budget(quota, i))));
    const expiration = options.ttlSeconds !== undefined ? Date.now() + Math.floor(options.ttlSeconds * 1000) : null;
    cacheSet(cacheKey, { value, metadata: options.metadata === undefined ? null : JSON.parse(JSON.stringify(options.metadata)) }, expiration);
  }

  async kvDelete(key: string): Promise<void> {
    checkKey(key, KV_LIMITS.keyBytes);
    const { i, stub } = await this.forKey(key);
    const cacheKey = this.name + "\0" + key;
    cacheDrop(cacheKey);
    this.noteBytes(i, unwrap(await stub.kvDelete(key)));
    cacheSet(cacheKey, null);
  }

  async kvList(options: { prefix?: string; cursor?: string; limit?: number }): Promise<{ keys: KvScanItem[]; list_complete: boolean; cursor?: string }> {
    const limit = clampLimit(options.limit, KV_LIMITS.listLimit);
    const prefix = options.prefix ?? "";
    const sources = (await this.all()).map((stub) => async (after: string, n: number) => {
      const page = unwrap(await stub.kvScan(prefix, after, n)) as { keys: KvScanItem[]; more: boolean };
      return { items: page.keys.map((k) => ({ pos: k.name, sort: k.name, item: k })), more: page.more };
    });
    const page = await merge(sources, options.cursor ? decodeCursor(options.cursor) : "", limit);
    return { keys: page.items, list_complete: !page.more, ...(page.more ? { cursor: encodeCursor(page.last) } : {}) };
  }

  // ---- Blob metadata ----

  async blobHead(key: string): Promise<BlobRecord | null> {
    checkKey(key, BLOB_LIMITS.keyBytes);
    const { stub } = await this.forKey(key);
    return unwrap(await stub.blobHead(key));
  }

  async blobPut(
    key: string,
    body: ReadableStream<Uint8Array> | ArrayBuffer,
    known: number | undefined,
    options: { contentType?: string; meta?: Record<string, string>; onlyIf?: BlobConditional },
    quota: number | null,
    /** The tenant whose space in BLOBS (c/<tenant>/…) holds the contents. */
    tenantId: string,
  ): Promise<BlobMeta | null> {
    checkKey(key, BLOB_LIMITS.keyBytes);
    const { i, stub } = await this.forKey(key);
    // A condition that already fails needs no upload.
    if (options.onlyIf && !conditionHolds(options.onlyIf, unwrap(await stub.blobHead(key))?.meta)) {
      if (body instanceof ReadableStream) await body.cancel();
      return null;
    }
    const content = unwrap(await stub.blobReserve(key, known ?? null, await this.budget(quota, i), tenantId));
    let size: number;
    try {
      size = await contentStore(this.env).put(content, body, known);
    } catch (error) {
      await stub.blobAbort(content);
      throw error;
    }
    const committed = unwrap(await stub.blobCommit(key, content, size, options, await this.budget(quota, i)));
    if (!committed) return null;
    this.noteBytes(i, committed.bytes);
    return committed.meta;
  }

  async blobDelete(keys: string[]): Promise<void> {
    for (const key of keys) checkKey(key, BLOB_LIMITS.keyBytes);
    const groups = new Map<number, string[]>();
    for (const key of keys) {
      const i = shardOf(key);
      groups.set(i, [...(groups.get(i) ?? []), key]);
    }
    const legacy = await this.legacy();
    await Promise.all(
      [...groups].map(async ([i, group]) => {
        if (legacy) for (const key of group) unwrap(await this.base().release("blob", key));
        this.noteBytes(i, unwrap(await this.shard(i).blobDelete(group)));
      }),
    );
  }

  async blobList(options: { prefix?: string; cursor?: string; limit?: number; delimiter?: string }): Promise<{ objects: BlobMeta[]; prefixes: string[]; truncated: boolean; cursor?: string }> {
    if (options.delimiter !== undefined && options.delimiter !== "/") throw new RootstockError("E_INVALID_REQUEST", 'the only delimiter is "/"');
    const limit = clampLimit(options.limit, BLOB_LIMITS.listLimit);
    const prefix = options.prefix ?? "";
    const sources = (await this.all()).map((stub) => async (after: string, n: number) => {
      const page = unwrap(await stub.blobScan(prefix, after, n, options.delimiter));
      return { items: page.items.map((item) => ({ pos: item.pos, sort: "object" in item ? item.object.key : item.prefix, item })), more: page.more };
    });
    const page = await merge<BlobScanItem>(sources, options.cursor ? decodeCursor(options.cursor) : "", limit);
    const objects: BlobMeta[] = [];
    const prefixes: string[] = [];
    for (const item of page.items) {
      if ("object" in item) objects.push(item.object);
      else prefixes.push(item.prefix);
    }
    return { objects, prefixes, truncated: page.more, ...(page.more ? { cursor: encodeCursor(page.last) } : {}) };
  }
}

type Source<T> = (after: string, n: number) => Promise<{ items: { pos: string; sort: string; item: T }[]; more: boolean }>;

/**
 * Merge sorted pages from several stores into one page of `limit` entries after `after`. An entry
 * is safe to return once every store that has more has gone past it; entries with the same sort key
 * (a common prefix in several shards, a key moving from the base) are returned once.
 */
export async function merge<T>(sources: Source<T>[], after: string, limit: number): Promise<{ items: T[]; more: boolean; last: string }> {
  const out: T[] = [];
  let cursor = after;
  for (;;) {
    const want = limit - out.length;
    const per = Math.min(want + 1, Math.ceil(want / sources.length) * 2 + 4);
    const pages = await Promise.all(sources.map((s) => s(cursor, per)));
    let boundary: string | undefined;
    for (const p of pages) {
      const last = p.items[p.items.length - 1];
      if (p.more && last && (boundary === undefined || compareKeys(last.pos, boundary) < 0)) boundary = last.pos;
    }
    const seen = new Set<string>();
    const safe = pages
      .flatMap((p) => p.items)
      .filter((e) => boundary === undefined || compareKeys(e.pos, boundary) <= 0)
      .sort((a, b) => compareKeys(a.sort, b.sort))
      .filter((e) => (seen.has(e.sort) ? false : (seen.add(e.sort), true)));
    const taken = safe.slice(0, want);
    for (const e of taken) out.push(e.item);
    if (taken.length > 0) cursor = taken[taken.length - 1]!.pos;
    if (safe.length > want) return { items: out, more: true, last: cursor };
    if (boundary === undefined) return { items: out, more: false, last: cursor };
    if (out.length >= limit) return { items: out, more: true, last: cursor };
  }
}
