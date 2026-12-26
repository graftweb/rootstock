import { describe, expect, it } from "vitest";
import type { PlatformEnv } from "../src/env.js";
import { hasObjects, objectOwner, objectStub, remoteStub, type ObjectCalls } from "../src/objects.js";
import { STATE_PROCESSES, workerdTopology } from "../src/workerd.js";

describe("objects of another process", () => {
  const calls: unknown[][] = [];
  const state: ObjectCalls = { call: async (...a) => (calls.push(a), "answer") };
  const env = { STATE_SQL: state, ROOTSTOCK_OBJECTS: JSON.stringify({ SQL: "STATE_SQL" }) } as unknown as PlatformEnv;

  it("forwards each method call by name, with its arguments", async () => {
    const stub = objectStub<undefined>(env, "SQL", "app:t1:com.a:sql:DB") as unknown as { query(q: unknown, quota: number): Promise<unknown> };
    expect(await stub.query({ sql: "SELECT 1" }, 10)).toBe("answer");
    expect(calls).toEqual([["SQL", "app:t1:com.a:sql:DB", "query", [{ sql: "SELECT 1" }, 10]]]);
  });

  it("is not a thenable, so that a promise resolved with it does not call the object", async () => {
    const stub = remoteStub(state, "KV", "x");
    expect((stub as { then?: unknown }).then).toBeUndefined();
    expect(await Promise.resolve(stub)).toBe(stub);
  });

  it("uses the local namespace when the process holds it, and refuses one it cannot reach", () => {
    const ns = { idFromName: (n: string) => "id:" + n, get: (id: string) => ({ id }) };
    expect(objectStub({ ...env, KV: ns } as unknown as PlatformEnv, "KV", "k")).toEqual({ id: "id:k" });
    expect(() => objectStub(env, "AUTH", "t1")).toThrow(/no AUTH objects/);
    expect([hasObjects(env, "SQL"), hasObjects(env, "RATELIMIT"), hasObjects({ RATELIMIT: ns }, "RATELIMIT")]).toEqual([true, false, true]);
  });

  it("tells the app an object belongs to from its name", () => {
    expect(objectOwner("app:t1:com.a:sql:DB")).toEqual({ tenantId: "t1", appId: "com.a" });
    expect(objectOwner("appstate:t1:com.a")).toEqual({ tenantId: "t1", appId: "com.a" });
    expect(objectOwner("logs:t1:com.a")).toEqual({ tenantId: "t1", appId: "com.a" });
    expect(objectOwner("shared:t1:kv:ns/x")).toBeUndefined();
    expect(objectOwner("t1")).toBeUndefined();
  });
});

describe("workerd topology", () => {
  const base = { port: 9000, dataDir: "/data", url: "http://localhost:9000", kek: "k", workerScript: "/w.js", runDir: "/data/run" };

  it("puts every namespace in exactly one state process, and none in the workers", () => {
    const procs = workerdTopology({ ...base, workers: 2 });
    expect(procs.map((p) => [p.name, p.port ?? p.health])).toEqual([
      ["control", "/data/run/control-health.sock"],
      ["sql", "/data/run/sql-health.sock"],
      ["worker-0", 9000],
      ["worker-1", 9001],
    ]);
    const held = (config: string) => [...config.matchAll(/durableObjectNamespace = "(\w+)"/g)].map((m) => m[1]);
    expect(held(procs[0]!.config)).toEqual(["RegistryObject", "AuthObject", "KvObject", "AppStateObject", "QueueObject", "LogObject", "RateLimitObject"]);
    expect(held(procs[1]!.config)).toEqual(["SqlObject"]);
    expect([...STATE_PROCESSES.control, ...STATE_PROCESSES.sql].sort()).toEqual(["APPSTATE", "AUTH", "KV", "LOGS", "QUEUES", "RATELIMIT", "REGISTRY", "SQL"]);
    for (const w of procs.slice(2)) {
      expect(held(w.config)).toEqual([]);
      expect(w.config).toContain('name = "LOADER"');
      expect(w.config).not.toContain("durableObjectStorage");
      expect(w.config).toContain('address = "unix:/data/run/control.sock", http = (capnpConnectHost = "capnp")');
    }
    expect(procs[1]!.config).not.toContain('name = "LOADER"');
    // The same storage directory, and the same unique keys as one process: the data directory is compatible.
    expect(procs[0]!.config).toContain('uniqueKey = "rootstock-registry"');
    expect(procs[1]!.config).toContain('disk = (path = "/data/do", writable = true)');
  });

  it("lets the control process deliver events through every worker", () => {
    const control = workerdTopology({ ...base, workers: 2 })[0]!.config;
    expect(control).toContain('(name = "EVENTS_1", service = "events-1")');
    expect(control).toContain('(name = "ROOTSTOCK_EVENTS", text = "[\\"EVENTS_0\\",\\"EVENTS_1\\"]")');
    expect(control).toContain('(name = "ROOTSTOCK_OBJECTS", text = "{\\"SQL\\":\\"STATE_SQL\\"}")');
  });
});
