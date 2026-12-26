import { describe, expect, it } from "vitest";
import { RootstockError } from "@graftweb/rootstock-protocol";
import { readZip } from "../src/control/zip.js";
import { BREAKER, breakerPolicy, cooldownMs } from "../src/control/breaker.js";
import { egressAllowed, isBlockedHost } from "../src/runtime/egress.js";
import { workerdConfig } from "../src/workerd.js";
import { LIMIT_ERROR } from "../src/runtime/wrapper.js";
import { limitBody, readLimited, safeDecode } from "../src/http.js";
import { storedZip } from "./helpers/zip.js";

const limits = { maxEntries: 10, maxBytes: 1000 };

describe("zip", () => {
  it("reads stored and deflated entries", async () => {
    const files = await readZip(storedZip({ "a.txt": "hello", "dir/b.js": "export default 1" }), limits);
    expect(new TextDecoder().decode(files.get("a.txt"))).toBe("hello");
    expect([...files.keys()]).toEqual(["a.txt", "dir/b.js"]);

    // A deflated entry: build one by hand with CompressionStream.
    const data = new TextEncoder().encode("deflate me ".repeat(20));
    const compressed = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
    const zip = storedZip({ "x.txt": compressed });
    const view = new DataView(zip.buffer);
    // Patch method to 8 and the uncompressed size and CRC in the local and central headers.
    const { crc32 } = await import("../src/control/zip.js");
    const crc = crc32(data);
    view.setUint16(8, 8, true);
    view.setUint32(14, crc, true);
    view.setUint32(22, data.length, true);
    const cd = 30 + "x.txt".length + compressed.length;
    view.setUint16(cd + 10, 8, true);
    view.setUint32(cd + 16, crc, true);
    view.setUint32(cd + 24, data.length, true);
    const out = await readZip(zip, limits);
    expect(new TextDecoder().decode(out.get("x.txt"))).toBe("deflate me ".repeat(20));
  });

  it("rejects garbage, bombs and bad checksums", async () => {
    await expect(readZip(new TextEncoder().encode("not a zip at all, really"), limits)).rejects.toBeInstanceOf(RootstockError);
    await expect(readZip(storedZip({ "a": "x".repeat(2000) }), limits)).rejects.toThrow(/too large/);
    const zip = storedZip({ "a.txt": "hello" });
    zip[30 + 5] = "j".charCodeAt(0);
    await expect(readZip(zip, limits)).rejects.toThrow(/checksum/);
  });
});

describe("egress", () => {
  it("never reaches private addresses", () => {
    for (const u of ["http://localhost/", "http://127.0.0.1/", "http://10.1.2.3/", "http://169.254.169.254/latest", "http://[::1]/", "http://[fd00::1]/", "http://[::ffff:127.0.0.1]/", "http://[::7f00:1]/", "http://[::127.0.0.1]/", "http://[2002:c0a8:101::1]/", "http://[64:ff9b::a00:1]/", "http://[::]/", "http://2130706433/", "http://foo.internal/", "ftp://example.com/"]) {
      expect(isBlockedHost(new URL(u)), u).toBe(true);
    }
    for (const u of ["https://api.openai.com/v1", "http://8.8.8.8/", "https://[2606:4700::1111]/", "http://[2002:808:808::1]/", "http://[::ffff:8.8.8.8]/"]) expect(isBlockedHost(new URL(u)), u).toBe(false);
  });

  it("follows net: permissions", () => {
    const perms = [{ resource: "net:https://api.example.com", access: ["fetch"] }];
    expect(egressAllowed(perms, "https://api.example.com")).toBe(true);
    expect(egressAllowed(perms, "https://api.example.com:8443")).toBe(false);
    expect(egressAllowed(perms, "http://api.example.com")).toBe(false);
  });
});

describe("workerd config", () => {
  it("declares every binding the platform worker uses", () => {
    const text = workerdConfig({ port: 8787, dataDir: "/data/", url: "http://localhost:8787", kek: "k", workerScript: "/w.js", adminKeys: "acme:key" });
    for (const s of ['name = "LOADER"', 'className = "RegistryObject"', 'className = "AppStateObject"', 'className = "RateLimitObject"', 'path = "/data/do"', 'path = "/data/blobs"', 'text = "acme:key"', 'allow = ["public"]', 'embed "/w.js"']) {
      expect(text).toContain(s);
    }
    expect(text).not.toContain("ROOTSTOCK_OPERATOR_KEY");
    expect(workerdConfig({ port: 1, dataDir: "/d", url: "u", kek: "k", workerScript: "/opt/x/worker.js", configDir: "/d" })).toContain('embed "../opt/x/worker.js"');
  });
});

describe("limit errors", () => {
  it("recognizes the platforms' messages", () => {
    for (const m of ["Too many subrequests.", "Worker exceeded CPU time limit.", "Dynamic worker concurrency limit exceeded", "Exceeded Memory Limit"]) expect(LIMIT_ERROR.test(m), m).toBe(true);
    expect(LIMIT_ERROR.test("boom")).toBe(false);
  });
});

describe("bodies and paths", () => {
  const chunked = (n: number) => new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < n; i++) c.enqueue(new Uint8Array(10)); c.close(); } });
  it("limits bodies without Content-Length", async () => {
    await expect(new Response(limitBody(chunked(3), 25)).arrayBuffer()).rejects.toThrow(/over 25 bytes/);
    expect((await new Response(limitBody(chunked(2), 25)).arrayBuffer()).byteLength).toBe(20);
    const req = (n: number) => new Request("https://x/", { method: "POST", body: chunked(n), duplex: "half" } as RequestInit);
    await expect(readLimited(req(3), 25)).rejects.toThrow(/over 25 bytes/);
    expect((await readLimited(req(2), 25)).byteLength).toBe(20);
  });
  it("decodes path segments safely", () => {
    expect(safeDecode("com.acme%2Ex")).toBe("com.acme.x");
    expect(safeDecode("%E0%A4")).toBeUndefined();
  });
});

describe("circuit breaker policy", () => {
  it("defaults, and takes overrides in seconds", () => {
    expect(breakerPolicy(undefined)).toEqual(BREAKER);
    expect(breakerPolicy("")).toEqual(BREAKER);
    expect(breakerPolicy('{"strikes":3,"windowSeconds":60}')).toEqual({ ...BREAKER, strikes: 3, windowMs: 60_000 });
    expect(breakerPolicy('{"restarts":0,"restartWindowSeconds":1.5}')).toEqual({ ...BREAKER, restarts: 0, restartWindowMs: 1500 });
    expect(breakerPolicy('{"cooldownSeconds":[60,600],"probes":1,"perCaller":0}')).toEqual({ ...BREAKER, cooldownsMs: [60_000, 600_000], probes: 1, perCaller: 0 });
    expect(breakerPolicy('{"cooldownSeconds":[]}').cooldownsMs).toEqual([]);
    expect([1, 2, 3, 9].map((level) => cooldownMs(BREAKER, level))).toEqual([300_000, 900_000, 3_600_000, 3_600_000]);
    expect(cooldownMs({ ...BREAKER, cooldownsMs: [] }, 1)).toBeUndefined();
  });

  it("refuses what it does not understand", () => {
    for (const bad of ["x", "[]", "null", '{"strike":3}', '{"strikes":-1}', '{"strikes":"3"}', '{"constructor":1}', '{"cooldownSeconds":5}', '{"cooldownSeconds":[0]}', '{"cooldownSeconds":[1,1,1,1,1,1,1,1,1,1,1]}']) {
      expect(() => breakerPolicy(bad), bad).toThrow(RootstockError);
    }
  });
});

describe("workerd config for the watchdog", () => {
  it("passes the in-flight log and breaker settings as text bindings", () => {
    const base = { port: 1, dataDir: "/d", url: "http://x", kek: "k", workerScript: "/w.js" };
    expect(workerdConfig(base)).not.toContain("ROOTSTOCK_INFLIGHT_LOG");
    const config = workerdConfig({ ...base, inflightLog: true, breaker: '{"strikes":3}' });
    expect(config).toContain('(name = "ROOTSTOCK_INFLIGHT_LOG", text = "stdout")');
    expect(config).toContain('(name = "ROOTSTOCK_BREAKER", text = "{\\"strikes\\":3}")');
  });
});
