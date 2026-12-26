import { WorkerEntrypoint } from "cloudflare:workers";
import { RootstockError, type BlobConditional, type BlobMeta, type SqlValue } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import type { OutgoingMessage } from "./queue.js";
import { contentStore, MAX_BLOB_BYTES, tooLarge } from "./content.js";
import { conditionHolds, type KvObject } from "./kv.js";
import { resourceObjectName, sharedObjectName } from "./names.js";
import { appStateObject, kvObject, queueObject, sqlObject } from "./objects.js";
import { allowance, requireWrite, type BindingProps } from "./policy.js";
import { capture, unwrap, type Result } from "./result.js";
import type { SqlObject, SqlQuery } from "./sql.js";

/*
 * The entrypoints an app worker's env holds, one stub per binding with props the gateway fixed
 * at load. Each call checks the current decision, quota and grant, then goes to the binding's
 * Durable Object. The app-facing shapes come from the bindings shim (shim.ts).
 */

abstract class Binding extends WorkerEntrypoint<PlatformEnv, BindingProps> {
  protected get props(): BindingProps {
    return this.ctx.props;
  }

  protected objectName(): string {
    const p = this.props;
    return p.shared ? sharedObjectName(p.tenantId, p.type as "kv" | "blob", p.shared.name) : resourceObjectName(p.tenantId, p.appId, p.type, p.binding);
  }

  protected allow() {
    return allowance(this.env, {}, this.props);
  }
}

export class SqlBinding extends Binding {
  private object(): DurableObjectStub<SqlObject> {
    return sqlObject(this.env, this.objectName());
  }

  async query(query: SqlQuery): Promise<Result<unknown>> {
    const allow = await capture(() => this.allow());
    if (!allow.ok) return allow;
    return this.object().query(query, allow.value.quota);
  }

  async batch(queries: { sql: string; params?: SqlValue[] }[]): Promise<Result<unknown>> {
    const allow = await capture(() => this.allow());
    if (!allow.ok) return allow;
    return this.object().batch(queries, allow.value.quota);
  }

  async exec(sql: string): Promise<Result<unknown>> {
    const allow = await capture(() => this.allow());
    if (!allow.ok) return allow;
    return this.object().exec(sql, allow.value.quota);
  }
}

abstract class KvBacked extends Binding {
  protected object(): DurableObjectStub<KvObject> {
    return kvObject(this.env, this.objectName());
  }
}

export class KvBinding extends KvBacked {
  get(key: string): Promise<Result<unknown>> {
    return capture(async () => {
      await this.allow();
      return unwrap(await this.object().kvGet(key));
    });
  }

  put(key: string, value: ArrayBuffer, options: { ttlSeconds?: number; metadata?: unknown } = {}): Promise<Result<void>> {
    return capture(async () => {
      const allow = await this.allow();
      requireWrite(allow, this.props);
      unwrap(await this.object().kvPut(key, value, { ttlSeconds: options.ttlSeconds, metadata: options.metadata }, allow.quota));
    });
  }

  delete(key: string): Promise<Result<void>> {
    return capture(async () => {
      requireWrite(await this.allow(), this.props);
      unwrap(await this.object().kvDelete(key));
    });
  }

  list(options: { prefix?: string; cursor?: string; limit?: number } = {}): Promise<Result<unknown>> {
    return capture(async () => {
      await this.allow();
      return unwrap(await this.object().kvList({ prefix: options.prefix, cursor: options.cursor, limit: options.limit }));
    });
  }
}

export class BlobBinding extends KvBacked {
  head(key: string): Promise<Result<BlobMeta | null>> {
    return capture(async () => {
      await this.allow();
      return unwrap(await this.object().blobHead(key))?.meta ?? null;
    });
  }

  get(
    key: string,
    options: { range?: { offset: number; length?: number }; onlyIf?: BlobConditional } = {},
  ): Promise<Result<{ meta: BlobMeta; body?: ReadableStream<Uint8Array> } | null>> {
    return capture(async () => {
      await this.allow();
      const record = unwrap(await this.object().blobHead(key));
      if (!record) return null;
      if (!conditionHolds(options.onlyIf, record.meta)) return { meta: record.meta };
      const range = options.range ? checkRange(options.range, record.meta.size) : undefined;
      const body = range?.length === 0 ? new Response(new Uint8Array()).body! : await contentStore(this.env).get(record.content, range);
      if (!body) return null;
      return { meta: record.meta, body };
    });
  }

  put(
    key: string,
    body: ReadableStream<Uint8Array> | ArrayBuffer,
    options: { contentType?: string; meta?: Record<string, string>; onlyIf?: BlobConditional; size?: number } = {},
  ): Promise<Result<BlobMeta | null>> {
    return capture(async () => {
      const allow = await this.allow();
      requireWrite(allow, this.props);
      if (!(body instanceof ReadableStream) && !(body instanceof ArrayBuffer)) {
        throw new RootstockError("E_INVALID_REQUEST", "a blob body must be a stream or bytes");
      }
      const known = body instanceof ArrayBuffer ? body.byteLength : options.size;
      if (known !== undefined && known > MAX_BLOB_BYTES) throw tooLarge();
      const object = this.object();
      // A condition that already fails needs no upload.
      if (options.onlyIf && !conditionHolds(options.onlyIf, unwrap(await object.blobHead(key))?.meta)) {
        if (body instanceof ReadableStream) await body.cancel();
        return null;
      }
      const content = unwrap(await object.blobReserve(key, known ?? null, allow.quota));
      let size: number;
      try {
        size = await contentStore(this.env).put(content, body, known);
      } catch (error) {
        await object.blobAbort(content);
        throw error;
      }
      return unwrap(
        await object.blobCommit(key, content, size, { contentType: options.contentType, meta: options.meta, onlyIf: options.onlyIf }, allow.quota),
      );
    });
  }

  delete(keys: string[]): Promise<Result<void>> {
    return capture(async () => {
      requireWrite(await this.allow(), this.props);
      unwrap(await this.object().blobDelete(keys));
    });
  }

  list(options: { prefix?: string; cursor?: string; limit?: number; delimiter?: string } = {}): Promise<Result<unknown>> {
    return capture(async () => {
      await this.allow();
      return unwrap(await this.object().blobList({ prefix: options.prefix, cursor: options.cursor, limit: options.limit, delimiter: options.delimiter }));
    });
  }
}

export class QueueBinding extends Binding {
  send(messages: OutgoingMessage[]): Promise<Result<void>> {
    return capture(async () => {
      await this.allow();
      const { tenantId, appId, binding } = this.props;
      const queue = queueObject(this.env, tenantId, appId, binding);
      // The RPC type drops the error variant (its detail is unknown): the result is a Result all the same.
      let sent = (await queue.send(messages)) as Result<void>;
      if (!sent.ok && sent.error.code === "E_NOT_FOUND") {
        // Not configured yet: an app activated before queues had their own objects.
        unwrap(await appStateObject(this.env, tenantId, appId).moveQueues());
        sent = (await queue.send(messages)) as Result<void>;
      }
      unwrap(sent);
    });
  }
}

function checkRange(range: { offset: number; length?: number }, size: number): { offset: number; length?: number } {
  const { offset, length } = range;
  if (!Number.isInteger(offset) || offset < 0 || (length !== undefined && (!Number.isInteger(length) || length < 0))) {
    throw new RootstockError("E_INVALID_REQUEST", "range offset and length must be non-negative integers");
  }
  const start = Math.min(offset, size);
  const end = length === undefined ? size : Math.min(size, start + length);
  return { offset: start, length: end - start };
}
