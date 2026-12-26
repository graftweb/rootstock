/*
 * rootstock export and rootstock import: an app's data as the ZIP of GET /v1/apps/{appId}/export,
 * and that ZIP sent back through the import endpoints (begin, one request per file, finish).
 *
 * The ZIP is read from its central directory, so each entry is streamed from the file and an
 * export of several gigabytes needs no memory for it. SQL and KV files go in requests of at most
 * IMPORT_REQUEST_BYTES, cut at a statement or a line; blobs go one request each.
 */
import { createWriteStream, existsSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { createInflateRaw } from "node:zlib";
import type { AdminClient } from "@graftweb/rootstock-host";
import { StatementSplitter, type DataExport } from "@graftweb/rootstock-protocol";
import { admin, adminClient, adminTarget, ADMIN_OPTIONS } from "./admin.js";
import { readManifest } from "./build.js";
import { CliError } from "./report.js";

export const DATA_USAGE = `  export                  Download the app's data (GET /v1/apps/<id>/export) as a ZIP
      --out <file>          Default <app>.rsdata.zip
  import <file>           Replace the data of an uninstalled app with an export, then deploy it
      --app <id>            For both: default the id in ./rootstock.json; and --url, --key, --tenant, --private-key`;

/** Largest SQL or KV request body: well under the request limits of the platforms. */
export const IMPORT_REQUEST_BYTES = 16 << 20;
/** Blobs sent at the same time. */
const BLOB_CONCURRENCY = 4;

interface Entry {
  name: string;
  method: number;
  size: number;
  compressedSize: number;
  localOffset: number;
}

/** The entries of a ZIP file, from its central directory (no ZIP64: exports stay under 4 GiB). */
export async function zipEntries(file: FileHandle): Promise<Map<string, Entry>> {
  const { size } = await file.stat();
  const tailSize = Math.min(size, 22 + 0xffff);
  const tail = Buffer.alloc(tailSize);
  await file.read(tail, 0, tailSize, size - tailSize);
  let eocd = -1;
  for (let i = tailSize - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new CliError("not a ZIP file (no end of central directory)");
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  const cd = Buffer.alloc(cdSize);
  await file.read(cd, 0, cdSize, cdOffset);
  const out = new Map<string, Entry>();
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw new CliError("a corrupt ZIP central directory");
    const method = cd.readUInt16LE(p + 10);
    const compressedSize = cd.readUInt32LE(p + 20);
    const entrySize = cd.readUInt32LE(p + 24);
    const nameLength = cd.readUInt16LE(p + 28);
    const extraLength = cd.readUInt16LE(p + 30);
    const commentLength = cd.readUInt16LE(p + 32);
    const localOffset = cd.readUInt32LE(p + 42);
    const name = cd.toString("utf8", p + 46, p + 46 + nameLength);
    if (method !== 0 && method !== 8) throw new CliError(name + ": compression method " + method + " is not supported");
    out.set(name, { name, method, size: entrySize, compressedSize, localOffset });
    p += 46 + nameLength + extraLength + commentLength;
  }
  return out;
}

async function entryStream(path: string, file: FileHandle, e: Entry): Promise<Readable> {
  const header = Buffer.alloc(30);
  await file.read(header, 0, 30, e.localOffset);
  if (header.readUInt32LE(0) !== 0x04034b50) throw new CliError(e.name + ": a corrupt ZIP entry");
  const start = e.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (e.compressedSize === 0) return Readable.from([]);
  const { createReadStream } = await import("node:fs");
  const raw = createReadStream(path, { start, end: start + e.compressedSize - 1 });
  return e.method === 8 ? raw.pipe(createInflateRaw()) : raw;
}

async function entryText(path: string, file: FileHandle, e: Entry): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of await entryStream(path, file, e)) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Text in pieces of at most `max` bytes, each ending where cut() says a piece may end. */
async function* pieces(source: Readable, max: number, cut: (chunk: string) => string[], end: () => string[]): AsyncIterable<string> {
  let piece: string[] = [];
  let bytes = 0;
  const add = function* (parts: string[]) {
    for (const s of parts) {
      const n = Buffer.byteLength(s);
      if (bytes + n > max && piece.length) {
        yield piece.join("");
        piece = [];
        bytes = 0;
      }
      piece.push(s);
      bytes += n;
    }
  };
  source.setEncoding("utf8");
  for await (const chunk of source) yield* add(cut(chunk as string));
  yield* add(end());
  if (piece.length) yield piece.join("");
}

function lineCutter(): { cut(chunk: string): string[]; end(): string[] } {
  let rest = "";
  return {
    cut(chunk) {
      rest += chunk;
      const k = rest.lastIndexOf("\n");
      if (k < 0) return [];
      const whole = rest.slice(0, k + 1);
      rest = rest.slice(k + 1);
      return whole.split(/(?<=\n)/);
    },
    end: () => (rest ? [rest + "\n"] : []),
  };
}

export interface ImportReport {
  appId: string;
  from: string;
  sql: Record<string, number>;
  kv: Record<string, number>;
  blob: Record<string, number>;
  secrets: string[];
}

/** Import an export file into an app; onProgress gets one line per resource. */
export async function importData(
  client: AdminClient,
  appId: string,
  path: string,
  onProgress: (line: string) => void = () => {},
  requestBytes = IMPORT_REQUEST_BYTES,
): Promise<ImportReport> {
  const file = await open(path, "r");
  try {
    const entries = await zipEntries(file);
    const head = entries.get("rootstock-export.json");
    if (!head) throw new CliError(path + " is not a Rootstock export (no rootstock-export.json)");
    const description = JSON.parse(await entryText(path, file, head)) as DataExport;
    await client.importBegin(appId, description);
    const report: ImportReport = { appId, from: description.appId, sql: {}, kv: {}, blob: {}, secrets: description.secrets ?? [] };
    for (const r of description.resources) {
      if (r.type === "sql") {
        const e = entries.get("sql/" + r.binding + ".sql");
        report.sql[r.binding] = 0;
        if (!e) continue;
        const splitter = new StatementSplitter();
        for await (const piece of pieces(await entryStream(path, file, e), requestBytes, (c) => splitter.push(c), () => splitter.end())) {
          report.sql[r.binding]! += (await client.importSql(appId, r.binding, piece)).statements;
        }
        onProgress("sql " + r.binding + ": " + report.sql[r.binding] + " statements");
      } else if (r.type === "kv") {
        const e = entries.get("kv/" + r.binding + ".jsonl");
        report.kv[r.binding] = 0;
        if (!e) continue;
        const lines = lineCutter();
        for await (const piece of pieces(await entryStream(path, file, e), requestBytes, lines.cut, lines.end)) {
          report.kv[r.binding]! += (await client.importKv(appId, r.binding, piece)).entries;
        }
        onProgress("kv " + r.binding + ": " + report.kv[r.binding] + " entries");
      } else if (r.type === "blob") {
        const index = entries.get("blob/" + r.binding + "/index.jsonl");
        report.blob[r.binding] = 0;
        if (!index) continue;
        const objects = (await entryText(path, file, index))
          .split("\n")
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l) as { key: string; file: string; size: number; contentType?: string; meta?: Record<string, string> });
        let next = 0;
        const worker = async () => {
          for (let i = next++; i < objects.length; i = next++) {
            const o = objects[i]!;
            const e = entries.get(o.file);
            if (!e) throw new CliError(path + ": " + o.file + " is missing");
            const body = Readable.toWeb(await entryStream(path, file, e)) as ReadableStream<Uint8Array>;
            await client.importBlob(appId, r.binding, o.key, body, { size: e.size, ...(o.contentType ? { contentType: o.contentType } : {}), ...(o.meta ? { meta: o.meta } : {}) });
            report.blob[r.binding]!++;
          }
        };
        await Promise.all(Array.from({ length: Math.min(BLOB_CONCURRENCY, objects.length) }, worker));
        onProgress("blob " + r.binding + ": " + report.blob[r.binding] + " objects");
      }
    }
    await client.importFinish(appId);
    return report;
  } finally {
    await file.close();
  }
}

export async function runData(cmd: "export" | "import", argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { ...ADMIN_OPTIONS, app: { type: "string" }, out: { type: "string" }, json: { type: "boolean" } } });
  const target = await adminTarget(v, cmd);
  const client = await adminClient(target);
  let app = v.app;
  if (!app) {
    if (!existsSync("rootstock.json")) throw new CliError(cmd + " needs the app id", [], "Pass --app <id>, or run it in the app's directory.");
    app = (await readManifest(".")).manifest.id;
  }
  if (cmd === "export") {
    const out = v.out ?? app + ".rsdata.zip";
    const res = await admin("export", target.url, client.export(app));
    let bytes = 0;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.byteLength;
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>), count, createWriteStream(out));
    if (v.json) console.log(JSON.stringify({ appId: app, out, bytes }));
    else console.log("exported " + app + " to " + out + " (" + bytes + " bytes)");
    return 0;
  }
  const path = positionals[0];
  if (!path) throw new CliError("import needs the export file", [], "rootstock import <app>.rsdata.zip --app <id>");
  const report = await admin("import", target.url, importData(client, app, path, (line) => v.json || console.error(line)));
  if (v.json) console.log(JSON.stringify(report));
  else {
    console.log("imported " + path + " into " + app + (report.from !== app ? " (exported from " + report.from + ")" : ""));
    if (report.secrets.length) console.log("  secrets are not exported; set them again: " + report.secrets.join(", "));
  }
  return 0;
}
