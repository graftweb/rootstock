import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { startWorkerd, type Workerd } from "./workerd-harness.js";

/*
 * KV namespaces and blob stores split over shards, the move of rows from before the split, quotas
 * across shards, and the shared resource admin API, in a real workerd.
 */

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/infra/${name}`, import.meta.url));
const KEK = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

const APP = String.raw`
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
async function attempt(fn) { try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, code: e.code, message: e.message }; } }

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const q = (name) => url.searchParams.get(name) ?? undefined;
    const kv = env[q("binding") ?? "CACHE"];
    switch (url.pathname) {
      case "/kv/fill":
        for (let i = 0; i < Number(q("n")); i++) await kv.put(q("prefix") + String(i).padStart(2, "0"), "v" + i);
        return json({ ok: true });
      case "/kv/put":
        return json(await attempt(() => kv.put(q("key"), q("value") ?? "x".repeat(Number(q("size"))))));
      case "/kv/get":
        return json(await attempt(() => kv.get(q("key"))));
      case "/kv/delete":
        return json(await attempt(() => kv.delete(q("key"))));
      case "/kv/list": {
        const names = [];
        let cursor;
        let pages = 0;
        do {
          const page = await kv.list({ prefix: q("prefix"), limit: Number(q("limit") ?? 1000), cursor });
          names.push(...page.keys.map((k) => k.name));
          cursor = page.list_complete ? undefined : page.cursor;
          pages++;
        } while (cursor);
        return json({ names, pages });
      }
      case "/blob/put":
        return json(await attempt(async () => (await env.FILES.put(q("key"), q("value") ?? "x")).key));
      case "/blob/get":
        return json(await attempt(async () => { const o = await env.FILES.get(q("key")); return o && (await o.text()); }));
      case "/blob/list": {
        const objects = [];
        const prefixes = [];
        let cursor;
        do {
          const page = await env.FILES.list({ prefix: q("prefix"), delimiter: q("delimiter"), limit: Number(q("limit") ?? 1000), cursor });
          objects.push(...page.objects.map((o) => o.key));
          prefixes.push(...page.prefixes);
          cursor = page.cursor;
        } while (cursor);
        return json({ objects, prefixes });
      }
    }
    return json({ error: "no route" }, 404);
  },
};
`;

const manifest = (id: string) => ({
  rootstock: 1,
  id,
  version: "1.0.0",
  compatibilityDate: "2026-12-01",
  resources: {
    CACHE: { type: "kv" },
    SMALL: { type: "kv", quota: "1KiB" },
    FILES: { type: "blob" },
    SHARED: { type: "kv", shared: "acme.crm/contacts", access: "rw" },
  },
});

let wd: Workerd;
const at = (appId: string) => {
  const base = "/acme/" + appId;
  return {
    install: (id = appId) => wd.fetch(base + "/install", { method: "POST", body: JSON.stringify({ manifest: manifest(id), code: APP }) }),
    app: async (path: string) => (await wd.fetch(base + "/app" + path)).json() as Promise<any>,
    json: async (path: string, init?: RequestInit) => (await wd.fetch(base + path, init)).json() as Promise<any>,
    send: (path: string, method: string, body?: unknown) => wd.fetch(base + path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
  };
};
const one = at("com.test.one");

async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (ok(value) || Date.now() > until) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
}

beforeAll(async () => {
  wd = await startWorkerd({
    entry: fixture("harness.ts"),
    replace: [[/\/auth\/index\.js$/, fixture("auth-stub.ts")]],
    vars: { ROOTSTOCK_KEK: KEK, ROOTSTOCK_URL: "http://rootstock.test" },
  });
  expect((await one.install()).status).toBe(200);
}, 30_000);

afterAll(async () => {
  await wd?.stop();
});

describe("kv and blob shards", () => {
  it("spreads keys over the shards and lists them in order, across pages", async () => {
    await one.app("/kv/fill?n=40&prefix=k/");
    await one.app("/kv/fill?n=5&prefix=j/");
    const shards = await one.json("/shards?type=kv&binding=CACHE");
    expect(shards.shards.reduce((a: number, b: number) => a + b, 0)).toBe(45);
    expect(shards.shards.filter((n: number) => n > 0).length).toBeGreaterThan(8);
    expect(shards.base).toBe(0);
    const expected = [...Array(40).keys()].map((i) => "k/" + String(i).padStart(2, "0"));
    const paged = await one.app("/kv/list?prefix=k/&limit=7");
    expect(paged.names).toEqual(expected);
    expect(paged.pages).toBe(6);
    expect((await one.app("/kv/list?prefix=k/1")).names).toEqual(expected.slice(10, 20));
    expect((await one.app("/kv/list")).names).toEqual([...[...Array(5).keys()].map((i) => "j/0" + i), ...expected]);
    expect(await one.app("/kv/get?key=k/07")).toEqual({ ok: true, value: "v7" });
  });

  it("lists blobs with a delimiter across shards", async () => {
    for (const key of ["d/a/1", "d/a/2", "d/b/1", "d/c.txt", "d/d.txt", "d/e/1", "d/e/2/x", "d/f.txt"]) await one.app("/blob/put?key=" + encodeURIComponent(key));
    for (const limit of [1, 2, 1000]) {
      expect(await one.app(`/blob/list?prefix=d/&delimiter=/&limit=${limit}`)).toEqual({ objects: ["d/c.txt", "d/d.txt", "d/f.txt"], prefixes: ["d/a/", "d/b/", "d/e/"] });
    }
    expect((await one.app("/blob/list?prefix=d/e/&limit=1")).objects).toEqual(["d/e/1", "d/e/2/x"]);
  });

  it("holds the quota across shards", async () => {
    const puts = [];
    for (const key of ["a", "b", "c", "d"]) puts.push(await one.app(`/kv/put?binding=SMALL&key=${key}&size=300`));
    expect(puts.slice(0, 3).every((p) => p.ok)).toBe(true);
    expect(puts[3]).toMatchObject({ ok: false, code: "E_QUOTA_EXCEEDED" });
    expect((await one.json("/admin/usage")).resources.SMALL).toMatchObject({ bytes: 903, objects: 3, quota: 1024 });
    expect((await one.app("/kv/delete?binding=SMALL&key=a")).ok).toBe(true);
    expect((await one.app("/kv/put?binding=SMALL&key=d&size=300")).ok).toBe(true);
  });

  it("moves rows from before the split to the shards, without losing writes or bringing back deletes", { timeout: 30_000 }, async () => {
    const old = at("com.test.old");
    const rows = [...Array(30).keys()].map((i) => ({ key: "old/" + String(i).padStart(2, "0"), value: "o" + i }));
    expect((await old.send("/legacy-kv", "POST", { type: "kv", binding: "CACHE", rows })).status).toBe(200);
    expect((await old.send("/legacy-kv", "POST", { type: "blob", binding: "FILES", rows: [{ key: "old.txt", value: "old blob" }] })).status).toBe(200);
    expect((await old.install()).status).toBe(200);
    expect(await old.app("/kv/get?key=old/01")).toEqual({ ok: true, value: "o1" });
    expect((await old.app("/kv/put?key=old/02&value=new")).ok).toBe(true);
    expect((await old.app("/kv/delete?key=old/03")).ok).toBe(true);
    expect(await old.app("/blob/get?key=old.txt")).toEqual({ ok: true, value: "old blob" });
    const moved = await eventually(() => old.json("/shards?type=kv&binding=CACHE"), (s) => s.base === 0);
    expect(moved.base).toBe(0);
    expect(moved.shards.reduce((a: number, b: number) => a + b, 0)).toBe(29);
    expect((await eventually(() => old.json("/shards?type=blob&binding=FILES"), (s) => s.base === 0)).base).toBe(0);
    const listed = await old.app("/kv/list?prefix=old/&limit=4");
    expect(listed.names).toEqual(rows.map((r) => r.key).filter((k) => k !== "old/03"));
    expect(await old.app("/kv/get?key=old/02")).toEqual({ ok: true, value: "new" });
    expect(await old.app("/kv/get?key=old/03")).toEqual({ ok: true, value: null });
    expect(await old.app("/kv/get?key=old/29")).toEqual({ ok: true, value: "o29" });
    expect(await old.app("/blob/get?key=old.txt")).toEqual({ ok: true, value: "old blob" });
    expect((await old.json("/admin/usage")).resources.CACHE).toMatchObject({ objects: 29 });
  });
});

describe("shared resources", () => {
  const PATH = "/shared/kv/acme.crm%2Fcontacts";

  it("reports usage, quota and grantees, and takes a quota of its own", async () => {
    await one.send("/grant", "POST", [{ resource: "infra:kv:acme.crm/contacts", access: ["r", "w"] }]);
    expect((await eventually(() => one.app("/kv/put?binding=SHARED&key=k&value=v"), (r) => r.ok)).ok).toBe(true);
    const info = await one.json(PATH);
    expect(info).toEqual({
      type: "kv",
      name: "acme.crm/contacts",
      resource: "infra:kv:acme.crm/contacts",
      bytes: 2,
      objects: 1,
      quota: 100 * 1024 * 1024,
      quotaSet: false,
      grantees: [{ appId: "com.test.one", access: "rw" }],
    });
    expect(await one.json("/shared")).toEqual({ items: [info] });

    const set = await one.json(PATH, { method: "PUT", body: JSON.stringify({ quota: 10 }) });
    expect(set).toMatchObject({ quota: 10, quotaSet: true });
    expect(await one.app("/kv/put?binding=SHARED&key=big&size=20")).toMatchObject({ ok: false, code: "E_QUOTA_EXCEEDED" });
    expect((await one.json("/admin/resources")).items.find((s: any) => s.binding === "SHARED")).toMatchObject({ quota: 10 });
    expect(await one.json(PATH, { method: "PUT", body: JSON.stringify({ quota: null }) })).toMatchObject({ quota: 100 * 1024 * 1024, quotaSet: false });
    expect((await one.app("/kv/put?binding=SHARED&key=big&size=20")).ok).toBe(true);

    expect((await one.send(PATH, "PUT", { quota: -1 })).status).toBe(400);
    expect((await one.send("/shared/kv/not-a-name", "GET")).status).toBe(404);
    expect((await one.send("/admin/resources", "PUT", [{ binding: "SHARED", granted: true, quota: 5 }])).status).toBe(400);
  });

  it("deletes a shared resource's data, refusing while apps hold grants unless forced", async () => {
    const refused = await one.send(PATH, "DELETE");
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as any).error).toMatchObject({ code: "E_CONFLICT", detail: { grantees: ["com.test.one"] } });
    expect(await one.json(PATH + "?force=true", { method: "DELETE" })).toEqual({ deleted: 2 });
    expect(await one.app("/kv/get?binding=SHARED&key=k")).toEqual({ ok: true, value: null });
    expect(await one.json(PATH)).toMatchObject({ bytes: 0, objects: 0 });
  });
});
