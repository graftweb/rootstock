import { describe, expect, it } from "vitest";
import { contentStore, UNSIZED_PART_BYTES } from "../src/infra/content.js";
import { LARGE_OPS, largeOp, largeOpLimit } from "../src/largeops.js";

describe("large operations", () => {
  it("run at most the limit at a time, in order", async () => {
    const env = { ROOTSTOCK_LARGE_OPS: "1" };
    const started: number[] = [];
    const release: (() => void)[] = [];
    const ops = [0, 1, 2].map((i) =>
      largeOp(env, async () => {
        started.push(i);
        await new Promise<void>((r) => release.push(r));
        return i;
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toEqual([0]);
    release[0]!();
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toEqual([0, 1]);
    release[1]!();
    await new Promise((r) => setTimeout(r, 10));
    release[2]!();
    expect(await Promise.all(ops)).toEqual([0, 1, 2]);
  });

  it("frees the turn of an operation that throws", async () => {
    const env = { ROOTSTOCK_LARGE_OPS: "1" };
    await expect(largeOp(env, async () => { throw new Error("no"); })).rejects.toThrow("no");
    expect(await largeOp(env, async () => "next")).toBe("next");
  });

  it("reads the limit from ROOTSTOCK_LARGE_OPS, the default for an invalid value", () => {
    expect(largeOpLimit(undefined)).toBe(LARGE_OPS);
    expect(largeOpLimit("4")).toBe(4);
    expect(largeOpLimit("0")).toBe(LARGE_OPS);
    expect(largeOpLimit("x")).toBe(LARGE_OPS);
  });
});

/** Enough of an R2 bucket to see what a write sends. */
function fakeBucket() {
  const calls: { put: number[]; parts: number[]; completed: number; aborted: number } = { put: [], parts: [], completed: 0, aborted: 0 };
  const stored = new Map<string, Uint8Array>();
  const bucket = {
    async put(key: string, value: Uint8Array) {
      calls.put.push(value.byteLength);
      stored.set(key, value.slice());
      return { size: value.byteLength };
    },
    async createMultipartUpload(key: string) {
      const parts: Uint8Array[] = [];
      return {
        async uploadPart(n: number, value: Uint8Array) {
          calls.parts.push(value.byteLength);
          parts[n - 1] = value.slice();
          return { partNumber: n, etag: String(n) };
        },
        async complete(uploaded: { partNumber: number }[]) {
          calls.completed++;
          const all = uploaded.map((p) => parts[p.partNumber - 1]!);
          const out = new Uint8Array(all.reduce((n, p) => n + p.byteLength, 0));
          let o = 0;
          for (const p of all) out.set(p, (o += p.byteLength) - p.byteLength);
          stored.set(key, out);
          return {};
        },
        async abort() {
          calls.aborted++;
        },
      };
    },
  };
  return { bucket, calls, stored };
}

/** A stream of size bytes (byte i = i % 251), in chunks of odd sizes. */
function stream(size: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= size) return controller.close();
      const n = Math.min(size - sent, 300_001);
      const chunk = new Uint8Array(n);
      for (let i = 0; i < n; i++) chunk[i] = (sent + i) % 251;
      sent += n;
      controller.enqueue(chunk);
    },
  });
}

describe("blob streams of unknown length on R2", () => {
  const id = "0".repeat(32);

  it("are written with one put when they fit in a part", async () => {
    const { bucket, calls, stored } = fakeBucket();
    expect(await contentStore({ BLOBS: bucket as never }).put(id, stream(1000))).toBe(1000);
    expect(calls).toMatchObject({ put: [1000], parts: [] });
    expect([...stored.values()][0]![999]).toBe(999 % 251);
  });

  it("are written in parts of the same size otherwise, one part in memory at a time", async () => {
    const { bucket, calls, stored } = fakeBucket();
    const size = 2 * UNSIZED_PART_BYTES + 12345;
    expect(await contentStore({ BLOBS: bucket as never }).put(id, stream(size))).toBe(size);
    expect(calls).toMatchObject({ put: [], parts: [UNSIZED_PART_BYTES, UNSIZED_PART_BYTES, 12345], completed: 1 });
    const out = [...stored.values()][0]!;
    expect(out.byteLength).toBe(size);
    expect(out[size - 1]).toBe((size - 1) % 251);
    expect(out[UNSIZED_PART_BYTES]).toBe(UNSIZED_PART_BYTES % 251);
  });

  it("send no empty last part when a stream ends at a part's end", async () => {
    const { bucket, calls } = fakeBucket();
    expect(await contentStore({ BLOBS: bucket as never }).put(id, stream(2 * UNSIZED_PART_BYTES))).toBe(2 * UNSIZED_PART_BYTES);
    expect(calls.parts).toEqual([UNSIZED_PART_BYTES, UNSIZED_PART_BYTES]);
  });

  it("abort the upload when the stream fails", async () => {
    const { bucket, calls } = fakeBucket();
    let n = 0;
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (n++ < 20) controller.enqueue(new Uint8Array(1 << 20));
        else controller.error(new Error("gone"));
      },
    });
    await expect(contentStore({ BLOBS: bucket as never }).put(id, failing)).rejects.toThrow("gone");
    expect(calls).toMatchObject({ completed: 0, aborted: 1 });
  });
});
