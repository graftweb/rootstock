import { describe, expect, it } from "vitest";
import { AuthImpl } from "../../src/auth/auth.js";
import { AUTH_CACHE_MS, cacheWindow, ContextCache } from "../../src/auth/cache.js";
import type { TenantContext } from "../../src/auth/store.js";
import { URL_BASE, errorCode, manifests, setup, testEnv } from "./helpers.js";

const ctx = (n: number) => ({ grants: {}, consents: {}, n }) as unknown as TenantContext;

describe("context cache", () => {
  it("reuses a context within the window, by tenant, user and apps", async () => {
    let now = 0;
    let loads = 0;
    const cache = new ContextCache(2000, () => now);
    const load = async () => ctx(++loads);
    expect(await cache.get("t", "u", ["b", "a"], load)).toMatchObject({ n: 1 });
    expect(await cache.get("t", "u", ["a", "b", "a"], load)).toMatchObject({ n: 1 });
    expect(await cache.get("t", undefined, ["a", "b"], load)).toMatchObject({ n: 2 });
    expect(await cache.get("t2", "u", ["a", "b"], load)).toMatchObject({ n: 3 });
    now = 1999;
    expect(await cache.get("t", "u", ["a", "b"], load)).toMatchObject({ n: 1 });
    now = 2000;
    expect(await cache.get("t", "u", ["a", "b"], load)).toMatchObject({ n: 4 });
  });

  it("forgets a tenant on invalidate, in-flight reads too, and never keeps a failure", async () => {
    let loads = 0;
    const cache = new ContextCache(2000, () => 0);
    const load = async () => ctx(++loads);
    await cache.get("t", "u", [], load);
    await cache.get("t2", "u", [], load);
    cache.invalidate("t");
    expect(await cache.get("t", "u", [], load)).toMatchObject({ n: 3 });
    expect(await cache.get("t2", "u", [], load)).toMatchObject({ n: 2 });
    let release!: (c: TenantContext) => void;
    const pending = cache.get("t3", "u", [], () => new Promise((r) => (release = r)));
    cache.invalidate("t3");
    release(ctx(0));
    await pending;
    expect(await cache.get("t3", "u", [], load)).toMatchObject({ n: 4 });
    await expect(cache.get("t4", "u", [], () => Promise.reject(new Error("down")))).rejects.toThrow("down");
    expect(await cache.get("t4", "u", [], load)).toMatchObject({ n: 5 });
  });

  it("reads every time with a window of 0", async () => {
    let loads = 0;
    const cache = new ContextCache(0, () => 0);
    await cache.get("t", "u", [], async () => ctx(++loads));
    await cache.get("t", "u", [], async () => ctx(++loads));
    expect(loads).toBe(2);
  });

  it("reads the window from ROOTSTOCK_AUTH_CACHE_MS", () => {
    expect(cacheWindow(undefined)).toBe(AUTH_CACHE_MS);
    expect(cacheWindow("")).toBe(AUTH_CACHE_MS);
    expect(cacheWindow("0")).toBe(0);
    expect(cacheWindow("500")).toBe(500);
    expect(cacheWindow("-1")).toBe(AUTH_CACHE_MS);
    expect(cacheWindow("1.5")).toBe(AUTH_CACHE_MS);
  });
});

describe("auth with the context cache", () => {
  it("makes one round trip per window, and sees its own writes at once", async () => {
    const s = await setup();
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.crm");
    const state = s.backend.states.get("acme")!;
    let reads = 0;
    const original = state.context.bind(state);
    state.context = (...args) => (reads++, original(...args));
    for (let i = 0; i < 5; i++) await s.authenticate(tok, "com.acme.crm");
    expect(reads).toBe(1);
    s.clock.advance(1000);
    await s.admin("POST", "/v1/users/u1/revoke");
    expect(await errorCode(s.authenticate(tok, "com.acme.crm"))).toBe("E_TOKEN_INVALID");
    expect(reads).toBe(2);
  });

  it("sees a revocation made in another isolate within the window", async () => {
    const s = await setup();
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.crm");
    const other = new AuthImpl(testEnv(), { backend: s.backend, now: s.clock.now, fetch: (() => Promise.reject(new Error("no network"))) as typeof fetch, manifest: async (_t, id) => manifests[id] });
    const authenticate = () =>
      other.authenticate(new Request(URL_BASE + "/acme/com.acme.crm/", { headers: { authorization: "Bearer " + tok } }), { tenantId: "acme", appId: "com.acme.crm", path: "/" }, manifests["com.acme.crm"]!);
    expect((await authenticate()).userId).toBe("u1");
    s.clock.advance(1000);
    await s.admin("POST", "/v1/users/u1/revoke");
    expect((await authenticate()).userId).toBe("u1");
    s.clock.advance(AUTH_CACHE_MS);
    expect(await errorCode(authenticate())).toBe("E_TOKEN_INVALID");
  });

  it("reads every time with cacheMs 0", async () => {
    const s = await setup();
    const tok = await s.token({ sub: "u1", azp: "com.acme.crm", via: "graft" }, "com.acme.crm");
    const strict = new AuthImpl(testEnv(), { backend: s.backend, now: s.clock.now, cacheMs: 0, manifest: async (_t, id) => manifests[id] });
    const authenticate = () =>
      strict.authenticate(new Request(URL_BASE + "/acme/com.acme.crm/", { headers: { authorization: "Bearer " + tok } }), { tenantId: "acme", appId: "com.acme.crm", path: "/" }, manifests["com.acme.crm"]!);
    expect((await authenticate()).userId).toBe("u1");
    s.clock.advance(1000);
    await s.admin("POST", "/v1/users/u1/revoke");
    expect(await errorCode(authenticate())).toBe("E_TOKEN_INVALID");
  });
});
