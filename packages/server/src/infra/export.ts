import type { PlatformEnv } from "../env.js";
import type { ActiveConfig } from "./appstate.js";
import { contentStore } from "./content.js";
import { resourceObjectName } from "./names.js";
import { ownSql } from "./objects.js";
import { Namespace, SHARDS } from "./shards.js";
import { unwrap } from "./result.js";
import { zipStream, type ZipEntry } from "./zip.js";

/*
 * GET /v1/apps/{appId}/export: the app's own data as a ZIP, streamed.
 *
 *   rootstock-export.json        format, app, time, resources (with each SQL database's applied
 *                                migrations), secret names (never values)
 *   sql/<binding>.sql            schema and rows as SQL statements (SQLite dialect)
 *   kv/<binding>.jsonl           { key, value (base64), metadata, expiration } per line
 *   blob/<binding>/index.jsonl   { key, file, size, etag, uploaded, contentType, meta } per line
 *   blob/<binding>/files/<n>     the contents
 *
 * Each resource is read page by page while the archive is written: the export is not a
 * snapshot across resources. Shared resources belong to the tenant and are not included.
 */

const PAGE = 200;
const encoder = new TextEncoder();

function base64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i += 0x8000) binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function* streamChunks(stream: ReadableStream<Uint8Array> | null): AsyncIterable<Uint8Array> {
  if (!stream) return;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

export function exportApp(
  env: PlatformEnv,
  tenantId: string,
  appId: string,
  resources: ActiveConfig["resources"],
  secrets: string[],
): ReadableStream<Uint8Array> {
  const own = resources.filter((r) => !r.shared && !r.readFrom);
  const sql = (binding: string) => ownSql(env, tenantId, appId, binding);
  /** The shards of a namespace, once the base has moved its old rows to them. */
  const shards = async (type: "kv" | "blob", binding: string) => {
    const ns = new Namespace(env, type, resourceObjectName(tenantId, appId, type, binding));
    await ns.settle();
    return [...Array(SHARDS).keys()].map((i) => ns.shard(i));
  };

  async function* entries(): AsyncIterable<ZipEntry> {
    const described = [];
    for (const r of own) {
      described.push(r.type === "sql" ? { binding: r.binding, type: r.type, migrations: unwrap(await sql(r.binding).migrations()) } : { binding: r.binding, type: r.type });
    }
    yield {
      name: "rootstock-export.json",
      data: JSON.stringify({ format: 1, tenantId, appId, exportedAt: Date.now(), resources: described, secrets }, null, 2),
    };
    for (const r of own) {
      if (r.type === "sql") {
        const stub = sql(r.binding);
        yield {
          name: `sql/${r.binding}.sql`,
          data: (async function* () {
            let cursor: { table?: string; offset?: number } | undefined = {};
            while (cursor) {
              const page: { sql: string; next?: { table: string; offset: number } } = unwrap(await stub.dump(cursor));
              if (page.sql) yield encoder.encode(page.sql + "\n");
              cursor = page.next;
            }
          })(),
        };
      } else if (r.type === "kv") {
        const stubs = await shards("kv", r.binding);
        yield {
          name: `kv/${r.binding}.jsonl`,
          data: (async function* () {
            for (const stub of stubs) {
              let after: string | undefined = "";
              while (after !== undefined) {
                const page: { entries: { key: string; value: ArrayBuffer; metadata: unknown; expiration: number | null }[]; next?: string } = unwrap(
                  await stub.kvPage(after, PAGE),
                );
                const lines = page.entries.map((e) => JSON.stringify({ key: e.key, value: base64(e.value), metadata: e.metadata, expiration: e.expiration }));
                if (lines.length > 0) yield encoder.encode(lines.join("\n") + "\n");
                after = page.next;
              }
            }
          })(),
        };
      } else if (r.type === "blob") {
        const index: string[] = [];
        let n = 0;
        for (const stub of await shards("blob", r.binding)) {
          let after: string | undefined = "";
          while (after !== undefined) {
            const page: { records: { meta: { key: string }; content: string }[]; next?: string } = unwrap(await stub.blobPage(after, PAGE));
            for (const record of page.records) {
              const file = `blob/${r.binding}/files/${n++}`;
              index.push(JSON.stringify({ ...record.meta, file }));
              yield { name: file, data: streamChunks(await contentStore(env).get(record.content)) };
            }
            after = page.next;
          }
        }
        yield { name: `blob/${r.binding}/index.jsonl`, data: index.length > 0 ? index.join("\n") + "\n" : "" };
      }
    }
  }

  return zipStream(entries());
}
