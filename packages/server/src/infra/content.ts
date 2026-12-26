import { RootstockError } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { largeOp } from "../largeops.js";

/*
 * Blob contents in BLOBS: an R2 bucket on Cloudflare, a writable disk service on workerd. Objects
 * are named by random content ids, never by app keys, so a key cannot reach another app's data or
 * a path outside the store. A content reference is "<tenant>/<id>", stored at
 * "c/<tenant>/<hh>/<id>", so a tenant's contents share a prefix. References written before the
 * tenant prefix existed are a bare "<id>" at "c/<hh>/<id>" and stay readable where they are.
 */

/** Largest object accepted. */
export const MAX_BLOB_BYTES = 5 * 1024 * 1024 * 1024;
/**
 * R2 needs a known length: a stream without one is written as a multipart upload in parts of this
 * size (R2's smallest but for the last), so only one part is in memory at a time.
 */
export const UNSIZED_PART_BYTES = 5 * 1024 * 1024;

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

export function contentStore(env: Pick<PlatformEnv, "BLOBS" | "ROOTSTOCK_LARGE_OPS">): ContentStore {
  return isR2(env.BLOBS) ? r2Store(env.BLOBS, env) : diskStore(env.BLOBS);
}

function r2Store(bucket: R2Bucket, env: Pick<PlatformEnv, "ROOTSTOCK_LARGE_OPS">): ContentStore {
  return {
    async put(id, body, length) {
      let value: ReadableStream | ArrayBuffer = body;
      if (body instanceof ReadableStream) {
        if (length !== undefined) {
          const fixed = new FixedLengthStream(length);
          void body.pipeTo(fixed.writable).catch(() => {});
          value = fixed.readable;
        } else {
          return largeOp(env, () => putInParts(bucket, contentPath(id), body));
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

/** Write a stream of unknown length to R2: one put when it fits in a part, a multipart upload otherwise. */
async function putInParts(bucket: R2Bucket, key: string, stream: ReadableStream<Uint8Array>): Promise<number> {
  const parts = new PartReader(stream);
  let part = await parts.next();
  if (part.last) {
    const object = await bucket.put(key, part.data);
    if (!object) throw new RootstockError("E_INTERNAL", "blob store write failed");
    return object.size;
  }
  const upload = await bucket.createMultipartUpload(key);
  try {
    const uploaded: R2UploadedPart[] = [];
    let size = 0;
    for (;;) {
      size += part.data.byteLength;
      if (size > MAX_BLOB_BYTES) throw tooLarge();
      // The stream can end right at a part's end: the next part is then empty, and is not sent.
      if (part.data.byteLength > 0 || uploaded.length === 0) uploaded.push(await upload.uploadPart(uploaded.length + 1, part.data));
      if (part.last) break;
      part = await parts.next();
    }
    await upload.complete(uploaded);
    return size;
  } catch (e) {
    await parts.cancel();
    await upload.abort().catch(() => {});
    throw e;
  }
}

/** A stream cut into parts of exactly UNSIZED_PART_BYTES; the last one can be shorter (or empty). */
class PartReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private rest: Uint8Array | undefined;
  private done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async next(): Promise<{ data: Uint8Array; last: boolean }> {
    const out = new Uint8Array(UNSIZED_PART_BYTES);
    let n = 0;
    for (;;) {
      if (this.rest) {
        const take = Math.min(this.rest.byteLength, UNSIZED_PART_BYTES - n);
        out.set(this.rest.subarray(0, take), n);
        n += take;
        this.rest = take < this.rest.byteLength ? this.rest.subarray(take) : undefined;
      }
      if (n === UNSIZED_PART_BYTES) return { data: out, last: false };
      if (this.done) return { data: out.subarray(0, n), last: true };
      const { done, value } = await this.reader.read();
      if (done) this.done = true;
      else this.rest = value;
    }
  }

  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => {});
  }
}
