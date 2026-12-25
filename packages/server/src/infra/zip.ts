import { RootstockError } from "@graftweb/rootstock-protocol";

/*
 * A streaming ZIP writer: entries are stored (not compressed), sizes and CRCs follow each entry
 * in a data descriptor, nothing is buffered beyond one chunk. No ZIP64: an archive is at most
 * 4 GiB and 65 535 entries.
 */

export interface ZipEntry {
  name: string;
  data: AsyncIterable<Uint8Array> | Uint8Array | string;
}

const LIMIT = 0xffffffff;
const encoder = new TextEncoder();

let table: Uint32Array | undefined;

export function crc32(data: Uint8Array, crc = 0): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = table[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

function dosTime(date: Date): { time: number; date: number } {
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
    date: ((Math.max(1980, date.getUTCFullYear()) - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  };
}

async function* chunks(data: ZipEntry["data"]): AsyncIterable<Uint8Array> {
  if (typeof data === "string") yield encoder.encode(data);
  else if (data instanceof Uint8Array) yield data;
  else yield* data;
}

export function zipStream(entries: AsyncIterable<ZipEntry>, now = new Date()): ReadableStream<Uint8Array> {
  const stamp = dosTime(now);
  const iterator = (async function* () {
    const central: Uint8Array[] = [];
    let offset = 0;
    let count = 0;
    for await (const entry of entries) {
      if (++count > 0xffff) throw new RootstockError("E_PAYLOAD_TOO_LARGE", "an export holds at most 65 535 entries");
      const name = encoder.encode(entry.name);
      const local = new Uint8Array(30 + name.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0808, true); // data descriptor, UTF-8 names
      lv.setUint16(8, 0, true);
      lv.setUint16(10, stamp.time, true);
      lv.setUint16(12, stamp.date, true);
      lv.setUint16(26, name.length, true);
      local.set(name, 30);
      const start = offset;
      yield local;
      offset += local.length;
      let crc = 0;
      let size = 0;
      for await (const chunk of chunks(entry.data)) {
        crc = crc32(chunk, crc);
        size += chunk.length;
        offset += chunk.length;
        if (size > LIMIT || offset > LIMIT) throw new RootstockError("E_PAYLOAD_TOO_LARGE", "an export is at most 4 GiB");
        yield chunk;
      }
      const descriptor = new Uint8Array(16);
      const dv = new DataView(descriptor.buffer);
      dv.setUint32(0, 0x08074b50, true);
      dv.setUint32(4, crc, true);
      dv.setUint32(8, size, true);
      dv.setUint32(12, size, true);
      yield descriptor;
      offset += 16;
      const header = new Uint8Array(46 + name.length);
      const hv = new DataView(header.buffer);
      hv.setUint32(0, 0x02014b50, true);
      hv.setUint16(4, 20, true);
      hv.setUint16(6, 20, true);
      hv.setUint16(8, 0x0808, true);
      hv.setUint16(12, stamp.time, true);
      hv.setUint16(14, stamp.date, true);
      hv.setUint32(16, crc, true);
      hv.setUint32(20, size, true);
      hv.setUint32(24, size, true);
      hv.setUint16(28, name.length, true);
      hv.setUint32(42, start, true);
      header.set(name, 46);
      central.push(header);
    }
    const centralStart = offset;
    let centralSize = 0;
    for (const header of central) {
      centralSize += header.length;
      yield header;
    }
    if (centralStart + centralSize > LIMIT) throw new RootstockError("E_PAYLOAD_TOO_LARGE", "an export is at most 4 GiB");
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, central.length, true);
    ev.setUint16(10, central.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, centralStart, true);
    yield end;
  })();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.(undefined);
    },
  });
}
