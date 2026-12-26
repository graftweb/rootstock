import { RootstockError, StatementSplitter } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { BLOB_LIMITS, KV_LIMITS } from "./kv.js";
import { checkKey, resourceObjectName } from "./names.js";
import { ownSql } from "./objects.js";
import { unwrap } from "./result.js";
import { Namespace, shardOf } from "./shards.js";

/*
 * Import, the inverse of export.ts: each request carries one file of an export, streamed.
 *
 *   sql/<binding>.sql            split into statements and run in batches
 *   kv/<binding>.jsonl           { key, value (base64), metadata, expiration } per line
 *   blob/<binding>/files/<n>     one request per object, with the fields of its index line
 *
 * Nothing here is a transaction across requests: control purges the app's data when an import
 * begins, so a failed import is simply started again.
 */

/** Statements run per call to the database. */
const SQL_BATCH_BYTES = 1 << 20;
/** KV bytes written per call. */
const KV_BATCH_BYTES = 4 << 20;

async function* textChunks(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  let rest = "";
  for await (const chunk of textChunks(body)) {
    rest += chunk;
    let k: number;
    while ((k = rest.indexOf("\n")) >= 0) {
      const line = rest.slice(0, k);
      rest = rest.slice(k + 1);
      if (line.trim()) yield line;
    }
  }
  if (rest.trim()) yield rest;
}

export async function importSql(env: PlatformEnv, tenantId: string, appId: string, binding: string, body: ReadableStream<Uint8Array>): Promise<{ statements: number }> {
  const db = ownSql(env, tenantId, appId, binding);
  const splitter = new StatementSplitter();
  let batch: string[] = [];
  let bytes = 0;
  let statements = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    unwrap(await db.exec(batch.join("\n"), null));
    statements += batch.length;
    batch = [];
    bytes = 0;
  };
  const add = async (list: string[]) => {
    for (const s of list) {
      batch.push(s);
      bytes += s.length;
      if (bytes >= SQL_BATCH_BYTES) await flush();
    }
  };
  for await (const chunk of textChunks(body)) await add(splitter.push(chunk));
  await add(splitter.end());
  await flush();
  return { statements };
}

function fromBase64(text: string): ArrayBuffer {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out.buffer;
}

export async function importKv(env: PlatformEnv, tenantId: string, appId: string, binding: string, body: ReadableStream<Uint8Array>): Promise<{ entries: number }> {
  // Each entry goes to its key's shard; the namespace was purged when the import began, so its base holds nothing to move.
  const ns = new Namespace(env, "kv", resourceObjectName(tenantId, appId, "kv", binding));
  let batch: { key: string; value: ArrayBuffer; metadata: unknown; expiration: number | null }[] = [];
  let bytes = 0;
  let entries = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const groups = new Map<number, typeof batch>();
    for (const e of batch) {
      const i = shardOf(e.key);
      groups.set(i, [...(groups.get(i) ?? []), e]);
    }
    const counts = await Promise.all([...groups].map(async ([i, group]) => unwrap(await ns.shard(i).kvImport(group))));
    entries += counts.reduce((a, b) => a + b, 0);
    batch = [];
    bytes = 0;
  };
  let n = 0;
  for await (const line of lines(body)) {
    n++;
    let e: { key?: unknown; value?: unknown; metadata?: unknown; expiration?: unknown };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      throw new RootstockError("E_REQUEST_INVALID", `line ${n} is not JSON`, { line: n });
    }
    if (typeof e.key !== "string" || typeof e.value !== "string" || (e.expiration != null && typeof e.expiration !== "number")) {
      throw new RootstockError("E_REQUEST_INVALID", `line ${n} must be { key, value (base64), metadata?, expiration? }`, { line: n });
    }
    checkKey(e.key, KV_LIMITS.keyBytes);
    let value: ArrayBuffer;
    try {
      value = fromBase64(e.value);
    } catch {
      throw new RootstockError("E_REQUEST_INVALID", `line ${n}: value is not base64`, { line: n });
    }
    if (value.byteLength > KV_LIMITS.valueBytes) throw new RootstockError("E_PAYLOAD_TOO_LARGE", `line ${n}: a KV value is at most ${KV_LIMITS.valueBytes} bytes`, { line: n });
    if (bytes + value.byteLength > KV_BATCH_BYTES) await flush();
    batch.push({ key: e.key, value, metadata: e.metadata ?? null, expiration: (e.expiration as number | null | undefined) ?? null });
    bytes += value.byteLength;
  }
  await flush();
  return { entries };
}

export async function importBlob(
  env: PlatformEnv,
  tenantId: string,
  appId: string,
  binding: string,
  key: string,
  body: ReadableStream<Uint8Array>,
  options: { size?: number; contentType?: string; meta?: Record<string, string> },
): Promise<{ key: string; size: number }> {
  checkKey(key, BLOB_LIMITS.keyBytes);
  const ns = new Namespace(env, "blob", resourceObjectName(tenantId, appId, "blob", binding));
  const meta = await ns.blobPut(key, body, options.size, { ...(options.contentType ? { contentType: options.contentType } : {}), ...(options.meta ? { meta: options.meta } : {}) }, null, tenantId);
  return { key, size: meta?.size ?? 0 };
}
