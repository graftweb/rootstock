import { describe, expect, it } from "vitest";
import type { PlatformEnv } from "../src/env.js";
import { knowsLocation, objectStub, rememberLocation } from "../src/objects.js";

describe("location hints", () => {
  it("go with the stubs of the tenant's objects, once this isolate knows them", () => {
    const seen: [string, unknown][] = [];
    const ns = { idFromName: (name: string) => name, get: (id: string, options?: unknown) => (seen.push([id, options]), {}) };
    const env = { SQL: ns, KV: ns, REGISTRY: ns, AUTH: ns, RATELIMIT: ns, LOGS: ns } as unknown as PlatformEnv;
    objectStub(env, "SQL", "app:t1:com.a:sql:DB");
    expect(knowsLocation("t1")).toBe(false);
    rememberLocation("t1", "weur");
    expect(knowsLocation("t1")).toBe(true);
    objectStub(env, "SQL", "app:t1:com.a:sql:DB");
    objectStub(env, "KV", "shared:t1:kv:acme/master#3");
    objectStub(env, "LOGS", "logs:t1:com.a");
    objectStub(env, "REGISTRY", "t1");
    objectStub(env, "AUTH", "t1");
    // Not the tenant's: other tenants, the platform's own objects, and rate limits (kept in memory).
    objectStub(env, "SQL", "app:t2:com.a:sql:DB");
    objectStub(env, "AUTH", "__platform");
    objectStub(env, "RATELIMIT", "app:t1:com.a");
    expect(seen.map(([, o]) => o)).toEqual([undefined, ...Array(5).fill({ locationHint: "weur" }), undefined, undefined, undefined]);
    // A registration without a hint clears it.
    rememberLocation("t1", undefined);
    seen.length = 0;
    objectStub(env, "SQL", "app:t1:com.a:sql:DB");
    expect(seen[0]![1]).toBeUndefined();
  });
});
