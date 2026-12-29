import { WorkerEntrypoint } from "cloudflare:workers";
import { RootstockError, type BlobConditional, type BlobMeta, type SqlValue } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { knowsLocation, rememberLocation } from "../objects.js";
import { createObserve } from "../observe/index.js";
import type { OutgoingMessage } from "./queue.js";
import { contentStore, MAX_BLOB_BYTES, tooLarge } from "./content.js";
import { conditionHolds } from "./kv.js";
import { resourceObjectName, sharedObjectName } from "./names.js";
import { appStateObject, queueObject, sqlObject } from "./objects.js";
import { Namespace } from "./shards.js";
import { allowance, requireWrite, type BindingProps } from "./policy.js";
import { capture, unwrap, type Result } from "./result.js";
import type { SqlObject, SqlQuery } from "./sql.js";

/*
 * The entrypoints an app worker's env holds, one stub per binding with props the gateway fixed
 * at load. Each call checks the current decision, quota and grant, then goes to the binding's
 * Durable Object. The app-facing shapes come from the bindings shim (shim.ts). Every call is
 * metered for the calling app (observe/meter.ts).
 */

const CALLS = { sql: "sqlCalls", kv: "kvCalls", blob: "blobCalls", queue: "queueCalls" } as const;

abstract class Binding extends WorkerEntrypoint<PlatformEnv, BindingProps> {
  protected get props(): BindingProps {
    return this.ctx.props;
  }

  protected objectName(): string {
    const p = this.props;
    // This isolate may not have read the tenant's pointer: the props carry its location.
    if (p.location !== undefined && !knowsLocation(p.tenantId)) rememberLocation(p.tenantId, p.location);
    if (p.readFrom) return resourceObjectName(p.tenantId, p.readFrom.appId, "sql", p.readFrom.binding);
    return p.shared ? sharedObjectName(p.tenantId, p.type as "kv" | "blob", p.shared.name) : resourceObjectName(p.tenantId, p.appId, p.type, p.binding);
  }

  /** The decision, quota and grant in force; every call of the binding goes through here once. */
  protected allow() {
    const p = this.props;
    createObserve(this.env).count(this.ctx, p.tenantId, p.appId, { [CALLS[p.type]]: 1 });
    return allowance(this.env, {}, p);
  }
}

export class SqlBinding extends Binding {
  private object(): DurableObjectStub<SqlObject> {
    return sqlObject(this.env, this.objectName());
  }

  async query(query: SqlQuery): Promise<Result<unknown>> {
    const allow = await capture(() => this.allow());
    if (!allow.ok) return allow;
    return this.object().query(query, allow.value.quota, !allow.value.write);
  }

  async batch(queries: { sql: string; params?: SqlValue[] }[], expect?: unknown, budget?: unknown): Promise<Result<unknown>> {
    const allow = await capture(() => this.allow());
    if (!allow.ok) return allow;
    return this.object().batch(queries, allow.value.quota, expect, budget, !allow.value.write);
  }

  async exec(sql: string): Promise<Result<unknown>> {
    const allow = await capture(() => this.allow());
    if (!allow.ok) return allow;
    return this.object().exec(sql, allow.value.quota, !allow.value.write);
  }
}

abstract class KvBacked extends Binding {
  protected namespace(): Namespace {
    return new Namespace(this.env, this.props.type as "kv" | "blob", this.objectName());
  }
}

export class KvBinding extends KvBacked {
  get(key: string): Promise<Result<unknown>> {
    return capture(async () => {
      await this.allow();
      return this.namespace().kvGet(key);
    });
  }

  put(key: string, value: ArrayBuffer, options: { ttlSeconds?: number; metadata?: unknown } = {}): Promise<Result<void>> {
    return capture(async () => {
      const allow = await this.allow();
      requireWrite(allow, this.props);
      await this.namespace().kvPut(key, value, { ttlSeconds: options.ttlSeconds, metadata: options.metadata }, allow.quota);
    });
  }

  delete(key: string): Promise<Result<void>> {
    return capture(async () => {
      requireWrite(await this.allow(), this.props);
      await this.namespace().kvDelete(key);
    });
  }

  list(options: { prefix?: string; cursor?: string; limit?: number } = {}): Promise<Result<unknown>> {
    return capture(async () => {
      await this.allow();
      return this.namespace().kvList({ prefix: options.prefix, cursor: options.cursor, limit: options.limit });
    });
  }
}

export class BlobBinding extends KvBacked {
  head(key: string): Promise<Result<BlobMeta | null>> {
    return capture(async () => {
      await this.allow();
      return (await this.namespace().blobHead(key))?.meta ?? null;
    });
  }

  get(
    key: string,
    options: { range?: { offset: number; length?: number }; onlyIf?: BlobConditional } = {},
  ): Promise<Result<{ meta: BlobMeta; body?: ReadableStream<Uint8Array> } | null>> {
    return capture(async () => {
      await this.allow();
      const record = await this.namespace().blobHead(key);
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
        throw new RootstockError("E_REQUEST_INVALID", "a blob body must be a stream or bytes");
      }
      const known = body instanceof ArrayBuffer ? body.byteLength : options.size;
      if (known !== undefined && known > MAX_BLOB_BYTES) throw tooLarge();
      return this.namespace().blobPut(key, body, known, { contentType: options.contentType, meta: options.meta, onlyIf: options.onlyIf }, allow.quota, this.props.tenantId);
    });
  }

  delete(keys: string[]): Promise<Result<void>> {
    return capture(async () => {
      requireWrite(await this.allow(), this.props);
      await this.namespace().blobDelete(keys);
    });
  }

  list(options: { prefix?: string; cursor?: string; limit?: number; delimiter?: string } = {}): Promise<Result<unknown>> {
    return capture(async () => {
      await this.allow();
      return this.namespace().blobList({ prefix: options.prefix, cursor: options.cursor, limit: options.limit, delimiter: options.delimiter });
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
    throw new RootstockError("E_REQUEST_INVALID", "range offset and length must be non-negative integers");
  }
  const start = Math.min(offset, size);
  const end = length === undefined ? size : Math.min(size, start + length);
  return { offset: start, length: end - start };
}
