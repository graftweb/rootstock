import { RootstockError } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";

/*
 * Blob contents in BLOBS: an R2 bucket on Cloudflare, a writable disk service on workerd. Objects
 * are named by random content ids, never by app keys, so a key cannot reach another app's data or
 * a path outside the store. A content reference is "<tenant>/<id>", stored at
 * "c/<tenant>/<hh>/<id>", so a tenant's contents share a prefix. References written before the
 * tenant prefix existed are a bare "<id>" at "c/<hh>/<id>" and stay readable where they are.
 */

/** Largest object accepted. */
export const MAX_BLOB_BYTES = 5 * 1024 * 1024 * 1024;
/** R2 needs a known length; a stream without one is buffered up to this size. */
export const MAX_UNSIZED_STREAM_BYTES = 32 * 1024 * 1024;

export interface ContentStore {
  /** Store a content; resolves to its size. */
  put(id: string, body: ReadableStream<Uint8Array> | ArrayBuffer, length?: number): Promise<number>;
  get(id: string, range?: { offset: number; length?: number }): Promise<ReadableStream<Uint8Array> | null>;
  delete(ids: string[]): Promise<void>;
}

const CONTENT_REF = /^(?:([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/)?([0-9a-f]{32})$/;

/** A new content reference in a tenant's space. */
export function newContentRef(tenantId: string): string {
  return tenantId + "/" + [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The content id of a reference: the blob's etag. */
export function contentId(ref: string): string {
  return parseRef(ref).id;
}

export function contentPath(ref: string): string {
  const { tenant, id } = parseRef(ref);
  return tenant === undefined ? `c/${id.slice(0, 2)}/${id}` : `c/${tenant}/${id.slice(0, 2)}/${id}`;
}

function parseRef(ref: string): { tenant?: string; id: string } {
  const m = CONTENT_REF.exec(ref);
  if (!m) throw new RootstockError("E_INTERNAL", "invalid content id");
  return m[1] === undefined ? { id: m[2]! } : { tenant: m[1], id: m[2]! };
}

/** A service binding answers any method name (RPC), so it is told apart by fetch(), which R2 lacks. */
function isR2(blobs: PlatformEnv["BLOBS"]): blobs is R2Bucket {
  return typeof (blobs as Fetcher).fetch !== "function";
}

export function contentStore(env: Pick<PlatformEnv, "BLOBS">): ContentStore {
  return isR2(env.BLOBS) ? r2Store(env.BLOBS) : diskStore(env.BLOBS);
}

function r2Store(bucket: R2Bucket): ContentStore {
  return {
    async put(id, body, length) {
      let value: ReadableStream | ArrayBuffer = body;
      if (body instanceof ReadableStream) {
        if (length !== undefined) {
          const fixed = new FixedLengthStream(length);
          void body.pipeTo(fixed.writable).catch(() => {});
          value = fixed.readable;
        } else {
          value = await collect(body, MAX_UNSIZED_STREAM_BYTES);
        }
      }
      const object = await bucket.put(contentPath(id), value);
      if (!object) throw new RootstockError("E_INTERNAL", "blob store write failed");
      return object.size;
    },
    async get(id, range) {
      const object = await bucket.get(contentPath(id), range ? { range: r2Range(range) } : undefined);
      return object && "body" in object ? (object.body as ReadableStream<Uint8Array>) : null;
    },
    async delete(ids) {
      for (let i = 0; i < ids.length; i += 1000) await bucket.delete(ids.slice(i, i + 1000).map(contentPath));
    },
  };
}

function r2Range(range: { offset: number; length?: number }): R2Range {
  return range.length === undefined ? { offset: range.offset } : { offset: range.offset, length: range.length };
}

function diskStore(disk: Fetcher): ContentStore {
  const url = (id: string) => `http://blobs/${contentPath(id)}`;
  return {
    async put(id, body) {
      let size = 0;
      let stream: ReadableStream<Uint8Array> | ArrayBuffer = body;
      if (body instanceof ReadableStream) {
        stream = body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              size += chunk.byteLength;
              if (size > MAX_BLOB_BYTES) controller.error(tooLarge());
              else controller.enqueue(chunk);
            },
          }),
        );
      } else {
        size = body.byteLength;
      }
      const response = await disk.fetch(url(id), { method: "PUT", body: stream });
      if (!response.ok) throw new RootstockError("E_INTERNAL", `blob store write failed (${response.status})`);
      return size;
    },
    async get(id, range) {
      const headers: Record<string, string> = {};
      if (range) headers.Range = `bytes=${range.offset}-${range.length === undefined ? "" : range.offset + range.length - 1}`;
      const response = await disk.fetch(url(id), { headers });
      if (response.status === 404) return null;
      if (response.status === 416) return new Response(new Uint8Array()).body;
      if (!response.ok) throw new RootstockError("E_INTERNAL", `blob store read failed (${response.status})`);
      return response.body;
    },
    async delete(ids) {
      await Promise.all(
        ids.map(async (id) => {
          const response = await disk.fetch(url(id), { method: "DELETE" });
          if (!response.ok && response.status !== 404) throw new RootstockError("E_INTERNAL", `blob store delete failed (${response.status})`);
        }),
      );
    },
  };
}

export function tooLarge(): RootstockError {
  return new RootstockError("E_PAYLOAD_TOO_LARGE", `a blob is at most ${MAX_BLOB_BYTES} bytes`, { maxBytes: MAX_BLOB_BYTES });
}

async function collect(stream: ReadableStream<Uint8Array>, max: number): Promise<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new RootstockError("E_PAYLOAD_TOO_LARGE", `a stream without a length is at most ${max} bytes; pass the size or a Blob`, { maxBytes: max });
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}
