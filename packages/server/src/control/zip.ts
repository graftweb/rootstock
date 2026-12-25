/*
 * A ZIP reader for .rootstock uploads: stored and deflated entries, no encryption, no ZIP64, no
 * multi-disk archives. Directory entries are skipped. Limits guard against zip bombs.
 */
import { RootstockError } from "@graftweb/rootstock-protocol";

export interface ZipLimits {
  /** Most entries. */
  maxEntries: number;
  /** Most uncompressed bytes in total. */
  maxBytes: number;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

const invalid = (message: string, detail?: Record<string, unknown>) => new RootstockError("E_PACKAGE_INVALID", message, detail);

/** The files of a ZIP archive, by path. Throws E_PACKAGE_INVALID on anything it cannot read. */
export async function readZip(data: Uint8Array, limits: ZipLimits): Promise<Map<string, Uint8Array>> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = (o: number) => view.getUint16(o, true);
  const u32 = (o: number) => view.getUint32(o, true);
  if (data.byteLength < 22) throw invalid("not a ZIP archive");

  // The end of central directory record is in the last 22 + 65535 bytes.
  let eocd = -1;
  for (let o = data.byteLength - 22; o >= Math.max(0, data.byteLength - 22 - 0xffff); o--) {
    if (u32(o) === EOCD) {
      eocd = o;
      break;
    }
  }
  if (eocd < 0) throw invalid("not a ZIP archive: no end of central directory");
  const count = u16(eocd + 10);
  const cdSize = u32(eocd + 12);
  const cdOffset = u32(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw invalid("ZIP64 archives are not supported");
  if (count > limits.maxEntries) throw invalid("too many files in the package", { max: limits.maxEntries });
  if (cdOffset + cdSize > eocd) throw invalid("corrupt ZIP central directory");

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const files = new Map<string, Uint8Array>();
  let total = 0;
  let o = cdOffset;
  for (let i = 0; i < count; i++) {
    if (o + 46 > eocd || u32(o) !== CENTRAL) throw invalid("corrupt ZIP central directory");
    const flags = u16(o + 8);
    const method = u16(o + 10);
    const crc = u32(o + 16);
    const compressedSize = u32(o + 20);
    const size = u32(o + 24);
    const nameLength = u16(o + 28);
    const extraLength = u16(o + 30);
    const commentLength = u16(o + 32);
    const localOffset = u32(o + 42);
    let name: string;
    try {
      name = decoder.decode(data.subarray(o + 46, o + 46 + nameLength));
    } catch {
      throw invalid("a file name in the package is not UTF-8");
    }
    o += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue;
    if (flags & 0x1) throw invalid("encrypted ZIP entries are not supported", { path: name });
    if (files.has(name)) throw invalid("duplicate path in the package", { path: name });
    total += size;
    if (total > limits.maxBytes) throw invalid("the package is too large when unpacked", { maxBytes: limits.maxBytes });

    if (localOffset + 30 > data.byteLength || u32(localOffset) !== LOCAL) throw invalid("corrupt ZIP entry", { path: name });
    const start = localOffset + 30 + u16(localOffset + 26) + u16(localOffset + 28);
    if (start + compressedSize > data.byteLength) throw invalid("corrupt ZIP entry", { path: name });
    const raw = data.subarray(start, start + compressedSize);
    let content: Uint8Array;
    if (method === 0) content = raw.slice();
    else if (method === 8) content = await inflate(raw, size, name);
    else throw invalid("unsupported ZIP compression method " + method, { path: name });
    if (content.byteLength !== size) throw invalid("ZIP entry size mismatch", { path: name });
    if (crc32(content) !== crc) throw invalid("ZIP entry checksum mismatch", { path: name });
    files.set(name, content);
  }
  return files;
}

async function inflate(raw: Uint8Array, size: number, path: string): Promise<Uint8Array> {
  const stream = new Blob([raw as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const out = new Uint8Array(size);
  let n = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.byteLength > size) throw invalid("ZIP entry size mismatch", { path });
      out.set(value, n);
      n += value.byteLength;
    }
  } catch (e) {
    if (e instanceof RootstockError) throw e;
    throw invalid("corrupt deflate data", { path });
  } finally {
    reader.releaseLock();
  }
  return n === size ? out : out.subarray(0, n);
}

let table: Uint32Array | undefined;

export function crc32(data: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = table[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
