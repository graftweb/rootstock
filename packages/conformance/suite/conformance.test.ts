/*
 * The conformance suite: the same fixtures and assertions on workerd and on Cloudflare.
 *
 *   npm run conformance -w packages/conformance                      a fresh workerd process
 *   CONFORMANCE_URL=https://… CONFORMANCE_OPERATOR_KEY=… npm run conformance -w packages/conformance
 *
 * CONFORMANCE_SLOW=1 adds the cron check (waits for the next minute).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appUrl, base64urlEncode, packageDigest, signJwt, type DeploymentGroup, type DeploymentGroupItemRequest, type Principal } from "@graftweb/rootstock-protocol";
import { createOperatorClient } from "@graftweb/rootstock-host";
import { startTarget, type Target } from "./target.js";
import { createTenant, errorCode, type Tenant } from "./tenant.js";
import { readZip } from "../../cli/src/zip.js";

type Outcome<T = unknown> = { ok: true; value: T } | { ok: false; code?: string; message: string };

let target: Target;
let t: Tenant;
const MAIN = "conformance.main";
const PEER = "conformance.peer";
const remote = Boolean(process.env.CONFORMANCE_URL);

async function outcome<T = unknown>(res: Response | Promise<Response>): Promise<Outcome<T>> {
  const r = await res;
  const text = await r.text();
  try {
    return JSON.parse(text) as Outcome<T>;
  } catch {
    throw new Error(`not an outcome (${r.status}): ${text.slice(0, 300)}`);
  }
}

async function value<T = unknown>(res: Response | Promise<Response>): Promise<T> {
  const o = await outcome<T>(res);
  if (!o.ok) throw new Error(`${o.code}: ${o.message}`);
  return o.value;
}

async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 30_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > until) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
}

beforeAll(async () => {
  target = await startTarget();
  t = await createTenant(target);
  await t.deploy("peer");
  await t.grantAll(PEER);
  await t.deploy("main");
  await t.grantAll(MAIN);
}, 120_000);

afterAll(async () => {
  await t?.dispose();
  await target?.stop();
});

describe("handler and principal", () => {
  it("runs the active deployment with its vars", async () => {
    const r = await t.call(MAIN, "/hello");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("hello from conformance");
  });

  it("passes the user principal with effective scopes", async () => {
    const p = (await (await t.call(MAIN, "/whoami", { as: { userId: "alice" } })).json()) as Principal;
    expect(p).toMatchObject({ tenantId: t.tenantId, kind: "user-delegated", userId: "alice" });
    expect(p.scopes).toEqual(expect.arrayContaining(["items.read", "items.write"]));
    expect(p.requestId).toBeTruthy();
  });

  it("narrows scopes to the user's ceiling", async () => {
    const p = (await (await t.call(MAIN, "/whoami", { as: { userId: "bob", scope: "items.read" } })).json()) as Principal;
    expect(p.scopes).toEqual(["items.read"]);
  });

  it("names the app the principal is for, and the scopes it lost and why", async () => {
    const p = (await (await t.call(MAIN, "/whoami", { as: { userId: "bob", scope: "items.read" } })).json()) as Principal;
    expect(p.target).toBe(MAIN);
    expect(p.denied).toEqual({ "items.write": "ceiling", "items.public": "ceiling" });
  });

  it("expands a named ceiling on every request, so that changing it applies to live tokens", async () => {
    const role = "conf-reader";
    await t.admin.putCeiling(role, "app:" + MAIN + ":items.read");
    try {
      const { access_token } = await t.tokens.exchange({ app: MAIN, userId: "erin", scope: "role:" + role });
      expect(access_token.length).toBeLessThan(1000);
      const whoami = async () => (await (await fetch(appUrl(target.url, t.tenantId, MAIN, "/whoami"), { headers: { authorization: "Bearer " + access_token } })).json()) as Principal;
      const p = await whoami();
      expect(p.scopes).toEqual(["items.read"]);
      expect(p.ceiling).toEqual(["role:" + role]);
      await t.admin.putCeiling(role, "app:" + MAIN + ":*");
      expect((await eventually(whoami, (q) => q.scopes.includes("items.write"), 10_000)).scopes).toEqual(expect.arrayContaining(["items.read", "items.write"]));
    } finally {
      await t.admin.deleteCeiling(role);
    }
  });

  it("refuses an assertion whose scope is over 16 KiB, and one naming an unknown ceiling", async () => {
    const scope = Array.from({ length: 800 }, (_, i) => "app:conformance.m" + String(i).padStart(4, "0") + ":*").join(" ");
    const refused = (s: string) => t.tokens.exchange({ app: MAIN, userId: "erin", scope: s }).then(() => undefined, (e: { code?: string; detail?: unknown }) => e);
    expect(await refused(scope)).toMatchObject({ code: "E_ASSERTION_INVALID", detail: { limit: 16 * 1024 } });
    expect(await refused("role:conf-nobody")).toMatchObject({ code: "E_ASSERTION_INVALID" });
  });

  it("says when the app offers this kind of caller no scope", async () => {
    const e = await t.tokens.exchange({ app: PEER }).then(
      () => undefined,
      (err: { code?: string; detail?: unknown }) => err,
    );
    expect(e).toMatchObject({ code: "E_FORBIDDEN", detail: { permissions: ["app:" + PEER + ":peer.read"], reason: "principal", principal: "anonymous" } });
  });

  it("refuses a token for nothing of the app, naming the permissions in full and the reason", async () => {
    const e = await t.tokens.exchange({ app: MAIN, userId: "bob", scope: "app:" + PEER + ":peer.read" }).then(
      () => undefined,
      (err: { code?: string; httpStatus?: number; detail?: unknown }) => err,
    );
    expect(e).toMatchObject({
      code: "E_FORBIDDEN",
      httpStatus: 403,
      detail: { permissions: expect.arrayContaining(["app:" + MAIN + ":items.read", "app:" + MAIN + ":items.write"]), userId: "bob", reason: "ceiling" },
    });
  });

  it("rejects requests without credentials outside public paths", async () => {
    const r = await t.call(MAIN, "/whoami", { as: "none" });
    expect(r.status).toBe(401);
    expect(await errorCode(r)).toBe("E_UNAUTHENTICATED");
  });

  it("rejects a token signed with another key", async () => {
    const { privateKey } = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign"])) as CryptoKeyPair;
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: target.url, aud: "app:" + MAIN, tnt: t.tenantId, sub: "mallory", scope: "*", iat: now, exp: now + 300, jti: base64urlEncode(crypto.getRandomValues(new Uint8Array(16))) };
    const forged = await signJwt({ alg: "EdDSA", typ: "at+jwt", kid: "forged" }, claims, privateKey);
    const r = await t.call(MAIN, "/whoami", { as: "none", headers: { authorization: "Bearer " + forged } });
    expect(r.status).toBe(401);
    expect(await errorCode(r)).toBe("E_TOKEN_INVALID");
  });

  it("serves granted public paths anonymously", async () => {
    const p = (await (await t.call(MAIN, "/public/whoami", { as: "none" })).json()) as Principal;
    expect(p).toMatchObject({ kind: "anonymous", scopes: [] });
  });

  it("accepts anonymous client tokens when the tenant allows them", async () => {
    const p = (await (await t.call(MAIN, "/whoami", { as: "anonymous" })).json()) as Principal;
    expect(p.kind).toBe("client");
    expect(p.userId).toBeUndefined();
    expect(p.scopes).toEqual(["items.public"]);
  });

  it("strips inbound Rootstock-* headers", async () => {
    const h = (await (await t.call(MAIN, "/headers", { headers: { "rootstock-principal": "forged", "rootstock-x": "1" } })).json()) as Record<string, string>;
    expect(h["rootstock-x"]).toBeUndefined();
    expect(h["rootstock-principal"]).not.toBe("forged");
    expect(h.authorization).toBeUndefined();
  });

  it("answers unknown tenants with E_NOT_FOUND", async () => {
    const r = await fetch(`${target.url}/no-such-tenant-${t.tenantId}/${MAIN}/hello`);
    expect(r.status).toBe(404);
    expect(await errorCode(r)).toBe("E_NOT_FOUND");
  });

  it("gives the worker only granted bindings, vars and env.RS", async () => {
    const e = await (await t.call(MAIN, "/env")).json() as { keys: string[]; tenantId: string; appId: string; resources: Record<string, { granted: boolean }> };
    expect(e.keys).toEqual(expect.arrayContaining(["DB", "CACHE", "SMALL", "FILES", "JOBS", "SLOW", "GREETING", "RS"]));
    expect(e).toMatchObject({ tenantId: t.tenantId, appId: MAIN });
    expect(e.resources.DB?.granted).toBe(true);
  });
});

describe("cors", () => {
  const ask = { origin: "https://host.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" };

  it("answers preflights on app paths without credentials, and lets any origin read the answers", async () => {
    const pre = await fetch(appUrl(target.url, t.tenantId, MAIN, "/whoami"), { method: "OPTIONS", headers: ask });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-headers")).toBe("authorization, content-type");
    expect(pre.headers.get("access-control-allow-methods")).toContain("POST");
    const res = await t.call(MAIN, "/whoami", { headers: { origin: "https://host.example" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("sends no CORS headers on the admin API", async () => {
    const pre = await fetch(target.url + "/v1/apps/" + MAIN + "/deployments", { method: "OPTIONS", headers: ask });
    expect(pre.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("sql", () => {
  it("applies migrations and reads back writes", async () => {
    expect(await value(t.call(MAIN, "/sql/items", { method: "POST", body: JSON.stringify({ id: "a", name: "first" }) }))).toEqual({ id: "a", name: "first" });
    expect(await value(t.call(MAIN, "/sql/items"))).toEqual([{ id: "a", name: "first" }]);
  });

  it("makes batch atomic", async () => {
    const r = (await (await t.call(MAIN, "/sql/batch-atomic")).json()) as { outcome: Outcome; left: number };
    expect(r.outcome.ok).toBe(false);
    expect(r.left).toBe(0);
  });

  it("rolls a batch back when a statement does not change the rows it was expected to", async () => {
    expect(await (await t.call(MAIN, "/sql/batch-expect?take=2")).json()).toEqual({ ok: true, qty: 0, moves: 1 });
    expect(await (await t.call(MAIN, "/sql/batch-expect?take=3")).json()).toEqual({
      ok: false,
      code: "E_SQL",
      qty: 2,
      moves: 0,
      detail: { cause: "expectation not met", failedExpectation: { index: 0, changes: { min: 1 }, actual: 0 }, index: 0 },
    });
  });

  it("stops a statement that reads more rows than its budget, and rolls its writes back", async () => {
    const exceeded = { ok: false, code: "E_SQL_BUDGET_EXCEEDED", budget: { rowsRead: 100 } };
    expect(await (await t.call(MAIN, "/sql/budget")).json()).toEqual({
      // A query that never ends is stopped as it returns rows; one that returns one row, when it is done.
      endless: exceeded,
      scan: exceeded,
      small: { ok: true, rows: 10 },
      update: exceeded,
      batch: { ...exceeded, index: 1 },
      invalid: { ok: false, code: "E_REQUEST_INVALID" },
      unchanged: true,
    });
  });

  it("says in Server-Timing how long the gateway and the app took, and the app's binding calls", async () => {
    const res = await t.call(MAIN, "/timing");
    expect(await res.text()).toBe("ok");
    expect(res.headers.get("rootstock-timing")).toBeNull();
    expect(res.headers.get("timing-allow-origin")).toBe("*");
    const entries = (res.headers.get("server-timing") ?? "").split(/,\s*/);
    expect(entries[0]).toBe('own;desc="the app"');
    const names = entries.map((e) => e.split(";")[0]);
    expect(names).toEqual(["own", "rs-app", "rs-sql", "rs-kv", "rs-gateway"]);
    expect(entries.find((e) => e.startsWith("rs-sql;"))).toMatch(/^rs-sql;dur=\d+;desc="3"$/);
    expect(entries.find((e) => e.startsWith("rs-kv;"))).toMatch(/^rs-kv;dur=\d+;desc="1"$/);
    const dur = (name: string) => Number(/dur=(\d+)/.exec(entries.find((e) => e.startsWith(name + ";"))!)![1]);
    expect(dur("rs-gateway")).toBeGreaterThanOrEqual(dur("rs-app"));
  });

  it("reports changes and raw rows", async () => {
    expect(await value(t.call(MAIN, "/sql/meta"))).toBe(1);
    expect(await value(t.call(MAIN, "/sql/raw"))).toEqual([["one", "two"], [1, "x"]]);
  });

  it("allows the virtual table modules fts5 (with the trigram tokenizer) and rtree, and refuses fts3, fts4 and geopoly", async () => {
    const m = (await (await t.call(MAIN, "/sql/modules")).json()) as Record<string, { ok: boolean; value?: { n: number }[]; code?: string }>;
    expect(m.fts5).toEqual({ ok: true, value: [{ n: 1 }] });
    // unicode61 does not split text without spaces, such as Chinese; trigram finds any substring of three characters or more.
    expect(m["fts5 trigram"]).toEqual({ ok: true, value: [{ n: 1 }] });
    expect(m["fts5 unicode61"]).toEqual({ ok: true, value: [{ n: 0 }] });
    expect(m.rtree).toEqual({ ok: true, value: [{ n: 1 }] });
    expect(m.json_each).toEqual({ ok: true, value: [{ n: 3 }] });
    for (const refused of ["fts3", "fts4", "geopoly"]) expect(m[refused]).toMatchObject({ ok: false, code: "E_SQL" });
  });

  it("fails bad statements with E_SQL", async () => {
    expect(await outcome(t.call(MAIN, "/sql/bad"))).toMatchObject({ ok: false, code: "E_SQL" });
  });

  it("rolls back a write that would go over the quota, and lets the app free space", async () => {
    await (await t.call(MAIN, "/sql/free")).text();
    const bytes = (await t.admin.getUsage(MAIN)).resources.DB!.bytes!;
    await t.grantAll(MAIN, { resources: [{ binding: "DB", quota: bytes + 16 * 1024 }] });
    try {
      // Decisions reach other isolates within 5 s; one that has not seen it yet fills the table, so free it each time.
      const r = await eventually(
        async () => {
          await (await t.call(MAIN, "/sql/free")).text();
          return (await (await t.call(MAIN, "/sql/fill")).json()) as { outcome: Outcome; rows: number };
        },
        (v) => !v.outcome.ok,
        15_000,
      );
      expect(r.outcome).toMatchObject({ ok: false, code: "E_QUOTA_EXCEEDED" });
      expect(r.rows).toBe(0);
    } finally {
      await t.grantAll(MAIN);
    }
  });
});

describe("kv", () => {
  // KV is eventually consistent: each isolate caches reads (missing keys included) for 2 s, and the next request
  // may run in another isolate, so a read in a later request waits for the write. list has no cache.
  it("puts, gets with metadata, lists and deletes", async () => {
    const stored = { value: '{"n":1}', metadata: { by: "conformance" } };
    const gone = { value: null, metadata: null };
    await value(t.call(MAIN, "/kv/user%2F1", { method: "PUT", body: JSON.stringify({ n: 1 }) }));
    expect(await eventually(() => value(t.call(MAIN, "/kv/user%2F1")), (v) => JSON.stringify(v) === JSON.stringify(stored), 10_000)).toEqual(stored);
    expect(await eventually(() => value(t.call(MAIN, "/kv-json/user%2F1")), (v) => v !== null, 10_000)).toEqual({ n: 1 });
    expect(await value(t.call(MAIN, "/kv?prefix=user%2F"))).toEqual(["user/1"]);
    await value(t.call(MAIN, "/kv/user%2F1", { method: "DELETE" }));
    expect(await eventually(() => value(t.call(MAIN, "/kv/user%2F1")), (v) => JSON.stringify(v) === JSON.stringify(gone), 10_000)).toEqual(gone);
  }, 60_000);

  it("isolates apps: the same binding name and key in another app is another store", async () => {
    await value(t.call(MAIN, "/kv/isolated", { method: "PUT", body: "main's" }));
    expect(await (await t.call(PEER, "/kv/isolated")).json()).toEqual({ ok: true, value: null });
  });

  it("fails writes over the quota with E_QUOTA_EXCEEDED", async () => {
    expect(await outcome(t.call(MAIN, "/small/big", { method: "PUT", body: "x".repeat(4096) }))).toMatchObject({ ok: false, code: "E_QUOTA_EXCEEDED" });
  });
  it("lists many keys in order across pages", async () => {
    // Two requests: binding calls count against the fixture's subrequest limit.
    await value(t.call(MAIN, "/kv-fill?prefix=many%2F0&n=15", { method: "POST" }));
    await value(t.call(MAIN, "/kv-fill?prefix=many%2F1&n=15", { method: "POST" }));
    const expected = ["0", "1"].flatMap((p) => [...Array(15).keys()].map((i) => "many/" + p + String(i).padStart(3, "0")));
    expect(await value(t.call(MAIN, "/kv-all?prefix=many%2F&limit=7"))).toEqual(expected);
    expect(await value(t.call(MAIN, "/kv-all?prefix=many%2F1"))).toEqual(expected.slice(15));
  }, 60_000);
});

describe("shared resources", () => {
  const NAME = "conformance.main/shared";
  const RESOURCE = "infra:kv:" + NAME;

  it("reports usage and grantees, holds the resource's own quota, and deletes it", async () => {
    await t.grantAll(MAIN, { app: [{ resource: RESOURCE, access: ["r", "w"] }] });
    expect(await eventually(() => outcome(t.call(MAIN, "/shared/k", { method: "PUT", body: "v" })), (o) => o.ok)).toMatchObject({ ok: true });
    const info = await t.admin.getSharedResource("kv", NAME);
    expect(info).toMatchObject({ resource: RESOURCE, bytes: 2, objects: 1, quotaSet: false, grantees: [{ appId: MAIN, access: "rw" }] });
    expect((await t.admin.listSharedResources()).items.map((r) => r.resource)).toContain(RESOURCE);

    expect(await t.admin.putSharedResource("kv", NAME, { quota: 10 })).toMatchObject({ quota: 10, quotaSet: true });
    // Isolates that have not seen the grant yet (≤ 5 s) answer E_FORBIDDEN; wait for the quota.
    const over = await eventually(() => outcome(t.call(MAIN, "/shared/big", { method: "PUT", body: "x".repeat(20) })), (o) => !o.ok && o.code !== "E_FORBIDDEN");
    expect(over).toMatchObject({ ok: false, code: "E_QUOTA_EXCEEDED" });
    await t.admin.putSharedResource("kv", NAME, { quota: null });

    await expect(t.admin.deleteSharedResource("kv", NAME)).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect((await t.admin.deleteSharedResource("kv", NAME, { force: true })).deleted).toBeGreaterThanOrEqual(1);
    expect(await eventually(() => value(t.call(MAIN, "/shared/k")), (v) => v === null)).toBeNull();
    expect(await t.admin.getSharedResource("kv", NAME)).toMatchObject({ bytes: 0, objects: 0 });
  }, 60_000);
});

describe("reading another app's SQL database", () => {
  const OWNER = "conformance.owner";
  const READER = "conformance.reader";
  const RESOURCE = "infra:sql:" + OWNER + "/DB";
  const owner = (exports?: string[]) => ({ id: OWNER, manifest: { resources: { DB: { type: "sql", migrations: "migrations/", ...(exports ? { exports } : {}) } }, schedules: [] } });
  const items = () => outcome<{ id: string }[]>(t.call(READER, "/sql/items"));

  it("reads an exported database with a grant, never writes it, and stops when the owner does", async () => {
    await t.deploy("main", owner(["items"]));
    await t.grantAll(OWNER);
    await value(t.call(OWNER, "/sql/items", { method: "POST", body: JSON.stringify({ id: "o-1", name: "owned" }) }));
    await t.deploy("main", { id: READER, manifest: { resources: { DB: { type: "sql", readFrom: { app: OWNER, binding: "DB" } } }, schedules: [] } });
    await t.grantAll(READER);
    expect((await t.admin.listResources(READER)).items).toEqual([expect.objectContaining({ binding: "DB", readFrom: RESOURCE, access: "r", granted: false })]);
    expect((await t.admin.listResources(OWNER)).items).toEqual([expect.objectContaining({ binding: "DB", exports: ["items"] })]);
    expect((await t.admin.describe(OWNER)).exports).toEqual({ DB: ["items"] });
    await expect(t.admin.putResources(READER, [{ binding: "DB", granted: true, quota: 1024 }])).rejects.toMatchObject({ code: "E_REQUEST_INVALID" });

    await t.grantAll(READER, { app: [{ resource: RESOURCE, access: ["r"] }] });
    expect(await eventually(items, (o) => o.ok)).toEqual({ ok: true, value: [{ id: "o-1", name: "owned" }] });
    expect(await outcome(t.call(READER, "/sql/items", { method: "POST", body: JSON.stringify({ id: "r-1", name: "x" }) }))).toMatchObject({ ok: false, code: "E_FORBIDDEN" });
    expect(await value(t.call(READER, "/sql/query", { method: "POST", body: JSON.stringify({ sql: "SELECT replace(name, 'o', '0') AS n FROM items" }) }))).toEqual([{ n: "0wned" }]);
    const sneaky = "WITH x(id) AS (SELECT 'r-2') INSERT INTO items (id, name) SELECT id, 'x' FROM x RETURNING id";
    expect(await outcome(t.call(READER, "/sql/query", { method: "POST", body: JSON.stringify({ sql: sneaky }) }))).toMatchObject({ ok: false, code: "E_FORBIDDEN" });
    expect(await (await t.call(READER, "/sql/batch-atomic")).json()).toMatchObject({ outcome: { ok: false, code: "E_FORBIDDEN" }, left: 0 });
    // SQLite reports the rows written by a script's last statement only: exec() is refused outright.
    const script = "WITH x(id) AS (SELECT 'r-3') INSERT INTO items (id, name) SELECT id, 'x' FROM x; SELECT 1";
    expect(await outcome(t.call(READER, "/sql/exec", { method: "POST", body: JSON.stringify({ sql: script }) }))).toMatchObject({ ok: false, code: "E_FORBIDDEN" });
    // A reader's statement always has a budget, so it cannot hold up the owner's database.
    const endless = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c";
    expect(await outcome(t.call(READER, "/sql/query", { method: "POST", body: JSON.stringify({ sql: endless }) }))).toMatchObject({ ok: false, code: "E_SQL_BUDGET_EXCEEDED" });
    expect(await value(t.call(OWNER, "/sql/items"))).toEqual([{ id: "o-1", name: "owned" }]);

    await t.deploy("main", owner());
    expect(await eventually(items, (o) => !o.ok)).toMatchObject({ ok: false, code: "E_FORBIDDEN" });
    await t.deploy("main", owner(["items"]));
    expect(await eventually(items, (o) => o.ok)).toMatchObject({ ok: true });
    await t.admin.uninstall(OWNER);
    expect(await eventually(items, (o) => !o.ok)).toMatchObject({ ok: false, code: "E_NO_DEPLOYMENT" });
  }, 120_000);
});

describe("blob", () => {
  it("puts, gets, ranges, heads, lists and deletes", async () => {
    const meta = await value<{ key: string; size: number; etag: string }>(t.call(MAIN, "/blob/docs%2Fa.txt", { method: "PUT", body: "0123456789", headers: { "content-type": "text/plain" } }));
    expect(meta).toMatchObject({ key: "docs/a.txt", size: 10 });
    const r = await t.call(MAIN, "/blob/docs%2Fa.txt");
    expect(await r.text()).toBe("0123456789");
    expect(r.headers.get("content-type")).toBe("text/plain");
    expect(JSON.parse(r.headers.get("x-meta") ?? "{}")).toEqual({ by: "conformance" });
    expect(await (await t.call(MAIN, "/blob/docs%2Fa.txt?offset=2&length=3")).text()).toBe("234");
    expect(await value(t.call(MAIN, "/blob-head/docs%2Fa.txt"))).toMatchObject({ size: 10, etag: meta.etag });
    await value(t.call(MAIN, "/blob/docs%2Fsub%2Fb.txt", { method: "PUT", body: "b" }));
    expect(await value(t.call(MAIN, "/blobs?prefix=docs%2F&delimiter=1"))).toEqual({ keys: ["docs/a.txt"], prefixes: ["docs/sub/"] });
    await value(t.call(MAIN, "/blob/docs%2Fa.txt", { method: "DELETE" }));
    expect(await value(t.call(MAIN, "/blob-head/docs%2Fa.txt"))).toBeNull();
  });

  it("stores a stream of unknown length larger than one upload part", async () => {
    const size = 11 * 1024 * 1024 + 7;
    expect(await value(t.call(MAIN, "/blob-stream/big?size=" + size, { method: "PUT" }))).toMatchObject({ key: "big", size });
    expect(await value(t.call(MAIN, "/blob-head/big"))).toMatchObject({ size });
    // Bytes across the 5 MiB part boundaries and at the end.
    for (const offset of [5 * 1024 * 1024 - 2, 10 * 1024 * 1024 - 2, size - 3]) {
      const bytes = new Uint8Array(await (await t.call(MAIN, `/blob/big?offset=${offset}&length=4`)).arrayBuffer());
      expect([...bytes]).toEqual([0, 1, 2, 3].map((i) => offset + i).filter((i) => i < size).map((i) => i % 251));
    }
    await value(t.call(MAIN, "/blob/big", { method: "DELETE" }));
  }, 60_000);

  it("honors onlyIf on put", async () => {
    const meta = await value<{ etag: string }>(t.call(MAIN, "/blob/cond", { method: "PUT", body: "v1" }));
    expect(await value(t.call(MAIN, "/blob-if/cond?etagMatches=nope", { method: "PUT", body: "v2" }))).toBeNull();
    expect(await value(t.call(MAIN, `/blob-if/cond?etagMatches=${encodeURIComponent(meta.etag)}`, { method: "PUT", body: "v2" }))).toMatchObject({ key: "cond" });
  });
});

describe("events", () => {
  it("delivers queue messages as the app, retrying the ones the app asks to retry", async () => {
    await value(t.call(MAIN, "/queue", { method: "POST", body: JSON.stringify({ job: "once" }) }));
    await value(t.call(MAIN, "/queue", { method: "POST", body: JSON.stringify({ job: "retry", failTimes: 1 }) }));
    const rows = await eventually(
      () => value<{ body: string; attempts: number; kind: string }[]>(t.call(MAIN, "/queue/received")),
      (rs) => rs.filter((r) => r.body.includes("retry")).length >= 2 && rs.some((r) => r.body.includes("once")),
    );
    expect(rows.filter((r) => r.body.includes("once")).map((r) => r.attempts)).toEqual([1]);
    expect(rows.filter((r) => r.body.includes("retry")).map((r) => r.attempts)).toEqual([1, 2]);
    expect(new Set(rows.map((r) => r.kind))).toEqual(new Set(["app"]));
  }, 60_000);

  it("delivers a partial batch after maxWaitMs, and a full batch at maxBatchSize", async () => {
    await value(t.call(MAIN, "/slow", { method: "POST", body: JSON.stringify([{ body: 1 }, { body: 2 }]) }));
    const first = await eventually(() => value<{ size: number; waited: number }[]>(t.call(MAIN, "/slow/batches")), (bs) => bs.length >= 1);
    expect(first.map((b) => b.size)).toEqual([2]);
    expect(first[0]!.waited).toBeGreaterThanOrEqual(1500);
    await value(t.call(MAIN, "/slow", { method: "POST", body: JSON.stringify([{ body: 3 }, { body: 4 }, { body: 5 }]) }));
    const both = await eventually(() => value<{ size: number }[]>(t.call(MAIN, "/slow/batches")), (bs) => bs.length >= 2);
    expect(both.map((b) => b.size)).toEqual([2, 3]);
    const info = (await t.admin.listQueues(MAIN)).items.find((q) => q.binding === "SLOW");
    expect(info).toMatchObject({ maxBatchSize: 3, maxWaitMs: 2000, maxConcurrency: 1, backlogAlert: 3 });
  }, 60_000);

  it("alerts when a queue's backlog reaches its threshold", async () => {
    await value(t.call(MAIN, "/slow", { method: "POST", body: JSON.stringify([1, 2, 3].map((n) => ({ body: n, delaySeconds: 600 }))) }));
    const slow = async () => (await t.admin.listQueues(MAIN)).items.find((q) => q.binding === "SLOW")!;
    expect(await eventually(slow, (q) => q.backlog === 3, 10_000)).toMatchObject({ backlog: 3, alerting: true });
    expect((await t.admin.getUsage(MAIN)).resources.SLOW).toMatchObject({ backlog: 3, alerting: true });
    const logs = await eventually(() => t.admin.listLogs(MAIN, { type: "alert" }), (p) => p.items.length > 0);
    expect(logs.items[0]).toMatchObject({ type: "alert", resource: "SLOW", backlog: 3, threshold: 3 });
  }, 60_000);

  it.runIf(process.env.CONFORMANCE_SLOW)("runs schedules as the app", async () => {
    const ticks = await eventually(() => value<{ name: string; kind: string }[]>(t.call(MAIN, "/ticks")), (ts) => ts.length > 0, 75_000);
    expect(ticks[0]).toMatchObject({ name: "tick", kind: "app" });
  }, 90_000);
});

describe("network", () => {
  it("lets granted egress through", async () => {
    expect(await value(t.call(MAIN, "/egress/allowed"))).toBe(200);
  });

  it("denies other egress with E_EGRESS_DENIED", async () => {
    expect(await outcome(t.call(MAIN, "/egress/denied"))).toMatchObject({ ok: false, code: "E_EGRESS_DENIED" });
  });
});

describe("app to app", () => {
  it("propagates the user's delegation and records the chain", async () => {
    const p = await value<Principal>(t.call(MAIN, "/peer/whoami", { as: { userId: "alice" } }));
    expect(p).toMatchObject({ tenantId: t.tenantId, userId: "alice", appId: MAIN });
    expect(p.chain).toEqual([MAIN]);
    expect(p.scopes).toEqual(["peer.read"]);
  });

  it("tells the calling app which permission of the target is missing, for whom and why", async () => {
    const r = (await (await t.call(MAIN, "/peer/raw", { as: { userId: "bob", scope: "app:" + MAIN + ":*" } })).json()) as { status: number; body: { error: { code: string; detail: Record<string, unknown> } } };
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ code: "E_FORBIDDEN", detail: { permissions: ["app:" + PEER + ":peer.read"], appId: MAIN, userId: "bob", reason: "ceiling" } });
    const p = await value<Principal>(t.call(MAIN, "/peer/whoami", { as: { userId: "alice" } }));
    expect(p.target).toBe(PEER);
  });

  it("with requireConsentForDelegation, needs the user's consent for the calling app, and drops it once withdrawn", async () => {
    // Isolates reuse a tenant's consents and policy for up to ROOTSTOCK_AUTH_CACHE_MS (default 2 s).
    const raw = async () => (await (await t.call(MAIN, "/peer/raw", { as: { userId: "dana" } })).json()) as { status: number; body: { error?: { code: string; detail: Record<string, unknown> } } };
    await t.admin.putPolicy({ requireConsentForDelegation: true });
    try {
      const refused = await eventually(raw, (r) => r.status === 403, 10_000);
      expect(refused.body.error).toMatchObject({ code: "E_CONSENT_REQUIRED", detail: { permissions: ["app:" + PEER + ":peer.read"], appId: MAIN, userId: "dana", reason: "consent" } });
      // The app's own scopes need no consent.
      expect((await t.call(MAIN, "/whoami", { as: { userId: "dana" } })).status).toBe(200);
      await t.admin.putConsent("dana", MAIN, { scopes: [{ resource: "app:" + PEER, access: ["peer.read"] }], offline: false });
      const allowed = await eventually(raw, (r) => r.status === 200, 10_000);
      expect(allowed.body).toMatchObject({ scopes: ["peer.read"], userId: "dana" });
      await t.admin.deleteConsent("dana", MAIN);
      expect((await eventually(raw, (r) => r.status === 403, 10_000)).body.error?.code).toBe("E_CONSENT_REQUIRED");
    } finally {
      await t.admin.putPolicy({ requireConsentForDelegation: false });
    }
  });

  it("acts for a user offline with an offline consent, until the host says the user's ceiling changed", async () => {
    const offline = async () => (await (await t.call(MAIN, "/peer/offline?user=gina")).json()) as { status: number; body: { error?: { code: string; detail?: Record<string, unknown> }; scopes?: string[] } };
    const grant = (await t.admin.getGrant(MAIN))!;
    const { grantId: _g, revision, tenantId: _t, appId: _a, ...input } = grant;
    await t.admin.putGrant(MAIN, { ...input, offline: true }, { ifMatch: revision });
    try {
      await t.admin.putConsent("gina", MAIN, { scopes: [{ resource: "app:" + PEER, access: ["peer.read"] }], offline: true });
      expect((await eventually(offline, (r) => r.status === 200, 10_000)).body).toMatchObject({ kind: "user-delegated", userId: "gina", scopes: ["peer.read"] });
      await t.admin.markCeilingChanged("gina");
      const stale = await eventually(offline, (r) => r.status === 403, 10_000);
      expect(stale.body.error).toMatchObject({ code: "E_CONSENT_REQUIRED", detail: { appId: MAIN, userId: "gina", reason: "consent", offline: true } });
      await new Promise((r) => setTimeout(r, 1100));
      await t.admin.putConsent("gina", MAIN, { scopes: [{ resource: "app:" + PEER, access: ["peer.read"] }], offline: true });
      expect((await eventually(offline, (r) => r.status === 200, 10_000)).status).toBe(200);
    } finally {
      await t.grantAll(MAIN);
    }
  });

  it("calls with the app's own identity when asked, needing an app grant", async () => {
    const denied = await outcome(t.call(MAIN, "/peer/as-app"));
    expect(denied).toMatchObject({ ok: false });
    await t.grantAll(MAIN, { app: [{ resource: "app:" + PEER, access: ["peer.read"] }] });
    const p = await eventually(() => outcome<Principal>(t.call(MAIN, "/peer/as-app")), (o) => o.ok, 10_000);
    expect(p).toMatchObject({ ok: true, value: { kind: "app", appId: MAIN, scopes: ["peer.read"] } });
  });

  // Cloudflare runs at most 4 distinct dynamic workers at once in one request context; the platform
  // queues further calls from a request instead of failing them (docs/design §1).
  it("runs a fan-out to more apps than may run at once", async () => {
    const apps = Array.from({ length: 8 }, (_, i) => `conformance.fan${i + 1}`);
    for (const id of apps) {
      await t.deploy("peer", { id });
      await t.grantAll(id);
    }
    await t.grantAll(MAIN, { app: [PEER, ...apps].map((id) => ({ resource: "app:" + id, access: ["peer.read"] })) });
    const results = await eventually(
      () => value<{ ok: boolean; appId?: string; code?: string }[]>(t.call(MAIN, "/fanout", { method: "POST", body: JSON.stringify({ apps }) })),
      (r) => r.every((x) => x.ok || x.code !== "E_FORBIDDEN"),
      10_000,
    );
    expect(results).toEqual(apps.map(() => ({ ok: true, appId: MAIN })));
  }, 120_000);
});

describe("audit", () => {
  it("records an app's entry as the app and the user it serves, and refuses what is not an entry", async () => {
    const entry = { action: "conformance.check", target: "t-1", detail: { n: 1 } };
    expect(await outcome(t.call(MAIN, "/audit", { method: "POST", body: JSON.stringify(entry), as: { userId: "carol" } }))).toEqual({ ok: true, value: null });
    const page = await t.admin.listAudit({ source: "app", appId: MAIN });
    expect(page.items.at(-1)).toMatchObject({ ...entry, source: "app", appId: MAIN, actor: { kind: "app", appId: MAIN, userId: "carol" } });
    expect(await outcome(t.call(MAIN, "/audit", { method: "POST", body: JSON.stringify({ action: "not an action" }), as: { userId: "carol" } }))).toMatchObject({ ok: false, code: "E_REQUEST_INVALID" });
  });
});

describe("revocation", () => {
  // Isolates reuse a tenant's revocations for up to ROOTSTOCK_AUTH_CACHE_MS (default 2 s; docs/design §7).
  const windowMs = Number(process.env.CONFORMANCE_AUTH_CACHE_MS ?? 2000);

  it("voids a user's earlier tokens within the cache window", async () => {
    const { access_token } = await t.tokens.exchange({ app: MAIN, userId: "carol" });
    const call = () => fetch(appUrl(target.url, t.tenantId, MAIN, "/whoami"), { headers: { authorization: "Bearer " + access_token } });
    expect((await call()).status).toBe(200);
    const revoked = Date.now();
    await t.admin.revokeUser("carol");
    let res = await call();
    while (res.status === 200 && Date.now() - revoked < windowMs + 5000) {
      await new Promise((r) => setTimeout(r, 100));
      res = await call();
    }
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("E_TOKEN_INVALID");
    // The admin call's own round trip counts: allow it and one poll on top of the window.
    expect(Date.now() - revoked).toBeLessThan(windowMs + 3000);
  });

  it("voids only the tokens of the apps named", async () => {
    const main = (await t.tokens.exchange({ app: MAIN, userId: "frank" })).access_token;
    const peer = (await t.tokens.exchange({ app: PEER, userId: "frank" })).access_token;
    const call = (app: string, token: string) => fetch(appUrl(target.url, t.tenantId, app, "/whoami"), { headers: { authorization: "Bearer " + token } });
    // Revocation compares against the token's iat, in seconds.
    await new Promise((r) => setTimeout(r, 1100));
    await t.admin.revokeUser("frank", undefined, [MAIN]);
    const res = await eventually(() => call(MAIN, main), (r) => r.status !== 200, windowMs + 5000);
    expect(res.status).toBe(401);
    expect((await call(PEER, peer)).status).toBe(200);
  });
});

// App origins (ROOTSTOCK_APP_ORIGIN): the workerd target always serves them; a remote one when
// CONFORMANCE_APP_ORIGIN names its template.
describe("app origins", () => {
  const on = () => Boolean(target.appOrigin);

  it("serves the app on its own origin with __Host- cookies and no sandbox", async (c) => {
    if (!on()) return c.skip();
    const r = await t.callOrigin(MAIN, "/origin/cookies", { headers: { cookie: "__Host-session=0; wide=1; __Host-other=2" } });
    const text = await r.text();
    expect(r.status, text).toBe(200);
    const body = JSON.parse(text) as { cookie: string; url: string };
    expect(new URL(body.url).origin).toBe(await t.origin(MAIN));
    expect(body.cookie).toBe("__Host-session=0; __Host-other=2");
    expect(r.headers.getSetCookie()).toEqual(["__Host-session=1; Secure; Path=/; HttpOnly; SameSite=Lax"]);
    expect(r.headers.get("content-security-policy")).toBeNull();
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("keeps the gateway's origin sandboxed and cookie-free", async () => {
    const r = await t.call(MAIN, "/origin/cookies", { headers: { cookie: "__Host-session=0" } });
    expect(((await r.json()) as { cookie: string | null }).cookie).toBeNull();
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(r.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("serves only the app on its origin: platform paths are the app's, other keys are not found", async (c) => {
    if (!on()) return c.skip();
    const own = await t.callOrigin(MAIN, "/v1/tenants/" + t.tenantId);
    expect(own.status).toBe(404);
    expect(((await own.json()) as { error: { message: string } }).error.message).toBe("GET /v1/tenants/" + t.tenantId);
    const other = await t.callOrigin("conformance.nothing-here", "/hello", { as: "none" });
    expect(await errorCode(other)).toBe("E_NOT_FOUND");
  });
});

describe("deployments", () => {
  it("refuses a deployment whose required secret is missing, then deploys once it is set", async () => {
    await expect(t.deploy("secret")).rejects.toMatchObject({ code: "E_SECRET_MISSING" });
    await t.admin.putSecret("conformance.secret", "API_TOKEN", "s3cret");
    await t.deploy("secret");
    await t.grantAll("conformance.secret");
    expect(await (await t.call("conformance.secret", "/")).json()).toEqual({ set: true, length: 6 });
  });

  it("serves the source a package carries, and names it in describe", async () => {
    const app = "conformance.sourced";
    await t.deploy("peer", { id: app, source: true });
    const { provenance } = await t.admin.describe(app);
    expect(provenance).toMatchObject({ source: { digest: expect.stringMatching(/^[0-9a-f]{64}$/) }, builder: expect.stringMatching(/^@graftweb\/rootstock-cli@/) });
    const source = await t.admin.getPackageSource(app, "active");
    expect(source.sourceDigest).toBe(provenance!.source!.digest);
    const files = readZip(source.zip);
    expect([...files.keys()].sort()).toEqual(["rootstock.json", "server/index.ts"]);
    const plain = await t.upload("peer", { id: "conformance.unsourced" });
    await expect(t.admin.getPackageSource("conformance.unsourced", plain.digest)).rejects.toMatchObject({ code: "E_NOT_FOUND" });
  });

  it("answers an app that was never deployed with E_NOT_FOUND or E_NO_DEPLOYMENT", async () => {
    const r = await t.call("conformance.nothing", "/", { as: "none" });
    expect(["E_NOT_FOUND", "E_NO_DEPLOYMENT"]).toContain(await errorCode(r));
  });

  // Point-in-time recovery exists on Cloudflare only; workerd refuses the restore and changes nothing (docs/design §10.10).
  it(remote ? "restores SQL and KV to before a deployment, with the code active then" : "refuses a point-in-time restore with E_UNSUPPORTED", { timeout: 120_000 }, async () => {
    const app = "conformance.restore";
    const first = await t.deploy("restore");
    await t.grantAll(app);
    const items = async (id?: string) => (await (await t.call(app, id ? "/?id=" + id : "/", id ? { method: "POST" } : {})).json()) as { rows: string[]; keys: string[] };
    await items("before");
    const second = await t.deploy("restore");
    expect(await items("after")).toEqual({ rows: ["after", "before"], keys: ["after", "before"] });
    if (!remote) {
      await expect(t.admin.restore(app, { before: second.id })).rejects.toMatchObject({ code: "E_UNSUPPORTED" });
      expect(await items()).toEqual({ rows: ["after", "before"], keys: ["after", "before"] });
      const { active, items: deployments } = await t.admin.listDeployments(app);
      expect(active).toBe(second.id);
      expect(deployments.find((d) => d.restoredBefore === second.id)).toMatchObject({ status: "failed", error: { code: "E_UNSUPPORTED" } });
      return;
    }
    const restored = await t.admin.restore(app, { before: second.id });
    expect(restored).toMatchObject({ status: "active", digest: first.digest, restoredBefore: second.id });
    await new Promise((r) => setTimeout(r, 1500));
    expect(await items()).toEqual({ rows: ["before"], keys: ["before"] });
  });
});

describe("catalog", () => {
  const APP = "conformance.cataloged";

  it("lets every tenant deploy a package the operator put in the catalog, without uploading it", async () => {
    const operator = createOperatorClient({ url: target.url, operatorKey: target.operatorKey });
    const p = await t.pack("peer", { id: APP });
    expect(await operator.putCatalogPackage(p.digest, p.zip as Uint8Array<ArrayBuffer>)).toMatchObject({ digest: p.digest, appId: APP, version: "1.0.0" });
    expect((await operator.listCatalogPackages()).items.map((i) => i.digest)).toContain(p.digest);
    expect(await packageDigest(readZip(await operator.getCatalogPackage(p.digest)))).toBe(p.digest);

    // A tenant deploys it by its digest; its package is the catalog's, served like its own.
    expect(await t.deployDigest(APP, "catalog:" + p.digest)).toMatchObject({ status: "active", digest: p.digest });
    await t.grantAll(APP);
    expect((await t.call(APP, "/whoami")).status).toBe(200);
    const stored = await t.admin.getPackage(APP, "active");
    expect(stored.digest).toBe(p.digest);
    expect(await packageDigest(readZip(stored.zip))).toBe(p.digest);
    expect(await t.admin.takeCatalogPackage(APP, p.digest)).toMatchObject({ digest: p.digest, catalog: true });
    await expect(t.admin.takeCatalogPackage("conformance.other", p.digest)).rejects.toMatchObject({ code: "E_PACKAGE_INVALID" });

    // Another tenant too, in a deployment group; but it reaches only the catalog, not this tenant's own packages.
    const other = await createTenant(target);
    try {
      const group = await other.admin.deployGroup({ items: [{ appId: APP, digest: "catalog:" + p.digest }] });
      expect(group.status).toBe("active");
      const own = await t.upload("peer", { id: "conformance.uncataloged" });
      await expect(other.admin.takeCatalogPackage("conformance.uncataloged", own.digest)).rejects.toMatchObject({ code: "E_NOT_FOUND" });
      await expect(other.admin.deploy("conformance.uncataloged", { digest: "catalog:" + own.digest })).rejects.toMatchObject({ code: "E_NOT_FOUND" });
      await expect(other.admin.deploy("conformance.uncataloged", { digest: own.digest })).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    } finally {
      await other.dispose();
    }
  }, 60_000);
});

describe("tenant location", () => {
  it("keeps the operator's location hint, and the tenant's objects are created with it", async () => {
    await expect(createTenant(target, { location: { hint: "mars" as never } })).rejects.toMatchObject({ code: "E_REQUEST_INVALID" });
    const placed = await createTenant(target, { location: { hint: "weur" } });
    try {
      const operator = createOperatorClient({ url: target.url, operatorKey: target.operatorKey });
      expect((await operator.getTenant(placed.tenantId)).location).toEqual({ hint: "weur" });
      await placed.deploy("peer");
      await placed.grantAll(PEER);
      const r = await placed.call(PEER, "/kv/missing");
      expect(await r.json()).toEqual({ ok: true, value: null });
      // Where its objects run: data centers on Cloudflare, one place on workerd.
      const where = await operator.getPlacement(placed.tenantId, [MAIN]).catch((e: { code?: string }) => e);
      expect(where).toMatchObject({ code: "E_NO_DEPLOYMENT" });
      const p = await operator.getPlacement(placed.tenantId, [PEER]);
      if (p.platform === "workerd") expect(p).toEqual({ tenantId: placed.tenantId, platform: "workerd", hint: "weur" });
      else {
        const dc = expect.stringMatching(/^[A-Z]{3}$/);
        expect(p).toMatchObject({ platform: "cloudflare", hint: "weur", gateway: dc, registry: dc, auth: dc, apps: { [PEER]: {} } });
      }
      await expect(operator.getPlacement("conf-never-registered")).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    } finally {
      await placed.dispose();
    }
  }, 60_000);
});

describe("grants decided with a deployment", () => {
  const APP = "conformance.granted";
  const peerRead = { resource: "app:" + PEER, access: ["peer.read"] };
  const asking = (version: string, app: string[]) => ({
    id: APP,
    manifest: { version, auth: { scopes: { "peer.read": { principals: ["user", "app"] } }, requests: { app } } },
  });
  const refused = (p: Promise<unknown>) => p.then(() => undefined, (e: { code?: string; detail?: Record<string, unknown> }) => e);

  it("tells what a stored package asks for before it was ever deployed", async () => {
    const { digest } = await t.upload("peer", asking("1.0.0", ["app:" + PEER + ":peer.read"]));
    const ar = await t.admin.getPackageAuthRequests(APP, digest);
    expect(ar).toMatchObject({ appId: APP, version: "1.0.0", requested: { app: [peerRead] }, missing: { app: [peerRead] } });
    await expect(t.admin.getPackageAuthRequests(APP, "0".repeat(64))).rejects.toMatchObject({ code: "E_NOT_FOUND" });
  });

  it("refuses with requireGrant until the grant covers the package, and writes the grant with the deployment", async () => {
    const v1 = asking("1.0.0", ["app:" + PEER + ":peer.read"]);
    expect(await refused(t.deploy("peer", { ...v1, requireGrant: true }))).toMatchObject({ code: "E_SCOPE_NOT_GRANTED" });
    expect(await t.admin.getGrant(APP)).toBeUndefined();
    const d = await t.deploy("peer", { ...v1, requireGrant: true, grant: { app: [peerRead], delegate: [], offline: false } });
    expect(d).toMatchObject({ status: "active", grantRevision: 1 });
    expect(await t.admin.getGrant(APP)).toMatchObject({ revision: 1, app: [peerRead] });
  }, 60_000);

  it("keeps the active deployment when the grant changed meanwhile, or an upgrade asks for more", async () => {
    const active = (await t.admin.listDeployments(APP)).active;
    const v2 = asking("2.0.0", ["app:" + PEER + ":peer.read", "host:notify.send"]);
    expect(await refused(t.deploy("peer", { ...v2, grant: { app: [peerRead], delegate: [], offline: false, ifMatch: 0 } }))).toMatchObject({ code: "E_CONFLICT", detail: { revision: 1 } });
    expect(await refused(t.deploy("peer", { ...v2, requireGrant: true }))).toMatchObject({ code: "E_SCOPE_NOT_GRANTED", detail: { missing: { app: [{ resource: "host:notify.send", access: ["call"] }] } } });
    expect((await t.admin.listDeployments(APP)).active).toBe(active);
    const d = await t.deploy("peer", { ...v2, requireGrant: true, grant: { app: [peerRead, { resource: "host:notify.send", access: ["call"] }], delegate: [], offline: false, ifMatch: 1 } });
    expect(d).toMatchObject({ status: "active", version: "2.0.0", grantRevision: 2 });
  }, 60_000);

  it("puts the grant back when the switch fails after it was written", async () => {
    // A first deployment cannot be a canary: that is found only at the switch, after the grant was written.
    const other = { ...asking("1.0.0", ["app:" + PEER + ":peer.read"]), id: "conformance.granted-back" };
    expect(await refused(t.deploy("peer", { ...other, canary: { percent: 50 }, grant: { app: [peerRead], delegate: [], offline: false } }))).toMatchObject({ code: "E_CONFLICT" });
    expect(await t.admin.getGrant("conformance.granted-back")).toBeUndefined();
  }, 60_000);
});

describe("deployment groups", () => {
  const A = "conformance.group-a";
  const B = "conformance.group-b";
  const version = async (app: string) => ((await (await t.call(app, "/")).json()) as { version: string }).version;
  // Other isolates keep a pointer for up to a second (docs/design §8.2).
  const versions = (v: string) => eventually(async () => [await version(A), await version(B)], (vs) => vs.every((x) => x === v), 10_000);
  const pkg = (id: string, v: string, MODE = "ok") => t.upload("safety", { id, manifest: { version: v, vars: { MODE } } });
  const group = async (items: DeploymentGroupItemRequest[]) => t.admin.deployGroup({ items });
  const refused = (p: Promise<unknown>) => p.then(() => undefined, (e: { code?: string; detail?: Record<string, unknown> }) => e);
  let first: DeploymentGroup;

  it("switches every app of a group together", async () => {
    first = await group([await pkg(A, "1.0.0"), await pkg(B, "1.0.0")]);
    expect(first).toMatchObject({ status: "active", items: [{ appId: A, status: "active" }, { appId: B, status: "active" }] });
    expect(await versions("1.0.0")).toEqual(["1.0.0", "1.0.0"]);
    expect((await t.admin.listDeployments(A)).items[0]).toMatchObject({ group: first.id, status: "active" });
  }, 60_000);

  it("switches none when one app fails its smoke check", async () => {
    const e = await refused(group([await pkg(A, "2.0.0"), await pkg(B, "2.0.0", "unhealthy")]));
    expect(e).toMatchObject({ code: "E_DEPLOY_CHECK_FAILED", detail: { appId: B } });
    const failed = (await t.admin.listDeploymentGroups()).items[0]!;
    expect(failed).toMatchObject({ status: "failed", error: { appId: B }, items: [{ appId: A, status: "failed" }, { appId: B, status: "failed" }] });
    // A passed its own check, and still did not switch.
    expect([await version(A), await version(B)]).toEqual(["1.0.0", "1.0.0"]);
  }, 60_000);

  it("begins none when one app may not begin, and rolls a whole group back", async () => {
    const stale = await refused(group([{ ...(await pkg(A, "3.0.0")), expectedActive: first.items[0]!.deployment }, { ...(await pkg(B, "3.0.0")), expectedActive: null }]));
    expect(stale).toMatchObject({ code: "E_CONFLICT", detail: { appId: B } });
    const before = (await t.admin.listDeployments(A)).items.length;
    const third = await group([await pkg(A, "3.0.0"), await pkg(B, "3.0.0")]);
    expect(third.status).toBe("active");
    expect(await versions("3.0.0")).toEqual(["3.0.0", "3.0.0"]);
    expect((await t.admin.listDeployments(A)).items.length).toBe(before + 1);
    const back = await t.admin.rollbackDeploymentGroup(third.id);
    expect(back).toMatchObject({ status: "active", rollbackOf: third.id });
    expect(await versions("1.0.0")).toEqual(["1.0.0", "1.0.0"]);
    expect(await refused(t.admin.rollbackDeploymentGroup(third.id))).toMatchObject({ code: "E_CONFLICT" });
  }, 90_000);

  it("decides each app's grant with the group: refused before anything begins, then written for the switch", async () => {
    const C = "conformance.group-c";
    const peerRead = { resource: "app:" + PEER, access: ["peer.read"] };
    const asking = await t.upload("peer", { id: C, manifest: { version: "1.0.0", auth: { scopes: { "peer.read": {} }, requests: { app: ["app:" + PEER + ":peer.read"] } } } });
    const a = await pkg(A, "4.0.0");
    const beforeA = (await t.admin.listDeployments(A)).items.length;
    expect(await refused(group([a, { ...asking, requireGrant: true }]))).toMatchObject({ code: "E_SCOPE_NOT_GRANTED", detail: { appId: C, missing: { app: [peerRead] } } });
    expect(await refused(group([a, { ...asking, grant: { app: [peerRead], delegate: [], offline: false, ifMatch: 3 } }]))).toMatchObject({ code: "E_CONFLICT", detail: { appId: C } });
    expect((await t.admin.listDeployments(A)).items.length).toBe(beforeA);
    const g = await group([a, { ...asking, requireGrant: true, grant: { app: [peerRead], delegate: [], offline: false } }]);
    expect(g).toMatchObject({ status: "active", items: [{ appId: A }, { appId: C, grantRevision: 1 }] });
    expect(g.items[0]!.grantRevision).toBeUndefined();
    expect(await t.admin.getGrant(C)).toMatchObject({ revision: 1, app: [peerRead] });
  }, 90_000);
});

describe("deployment safety", () => {
  const SAFE = "conformance.safety";
  const version = async () => ((await (await t.call(SAFE, "/")).json()) as { version: string }).version;
  const history = () => t.admin.listDeployments(SAFE);
  const mode = (version: string, MODE: string) => ({ manifest: { version, vars: { MODE } } });

  it("checks a deployment before it takes traffic, and keeps the active one when the check fails", async () => {
    const first = await t.deploy("safety", mode("1.0.0", "ok"));
    expect(first.check).toMatchObject({ result: "passed", status: 204 });
    await t.grantAll(SAFE);
    await expect(t.deploy("safety", mode("1.1.0", "unhealthy"))).rejects.toMatchObject({ code: "E_DEPLOY_CHECK_FAILED" });
    const h = await history();
    expect(h.active).toBe(first.id);
    expect(h.items[0]).toMatchObject({ version: "1.1.0", status: "failed", error: { code: "E_DEPLOY_CHECK_FAILED" }, check: { result: "failed", status: 503 } });
    expect(await version()).toBe("1.0.0");
  });

  it("rolls back a canary whose requests fail, and promotes one whose requests succeed", async () => {
    const bad = await t.deploy("safety", { ...mode("2.0.0", "failing"), canary: { percent: 50, requests: 20, maxErrorRate: 0.1 } });
    expect(bad.status).toBe("canary");
    const failed = await eventually(
      async () => {
        await t.call(SAFE, "/");
        return (await history()).items.find((d) => d.id === bad.id)!;
      },
      (d) => d.status !== "canary",
    );
    expect(failed).toMatchObject({ status: "failed", error: { code: "E_CANARY_FAILED" }, canary: { outcome: "failed", failed: 3 } });
    expect(await eventually(version, (v) => v === "1.0.0")).toBe("1.0.0");

    const good = await t.deploy("safety", { ...mode("3.0.0", "ok"), canary: { percent: 50, requests: 10, maxErrorRate: 0 } });
    const seen = new Set<string>();
    const h = await eventually(
      async () => {
        seen.add(await version());
        return history();
      },
      (h) => h.active === good.id,
    );
    expect(h.active).toBe(good.id);
    expect([...seen].sort()).toEqual(["1.0.0", "3.0.0"]);
    expect(await eventually(version, (v) => v === "3.0.0")).toBe("3.0.0");
  }, 90_000);

  it("decides a canary at its deadline, and lets an admin abort one", async () => {
    const timed = await t.deploy("safety", { ...mode("4.0.0", "ok"), canary: { percent: 1, durationMinutes: 0.05 } });
    expect((await eventually(history, (h) => h.active === timed.id)).active).toBe(timed.id);
    const aborted = await t.deploy("safety", { ...mode("5.0.0", "ok"), canary: { percent: 1 } });
    expect(await t.admin.endCanary(SAFE, "abort")).toMatchObject({ id: aborted.id, status: "failed", canary: { outcome: "aborted" } });
    expect((await history()).active).toBe(timed.id);
  }, 60_000);
});

describe("rate limits", () => {
  const BENCH = "bench.main";
  const FLOOD_CONNECTIONS = 50;
  const ping = (userId: string) => t.call(BENCH, "/ping", { as: { userId } });
  const flood = async (users: string[], each: number) => {
    // Tokens first (the token client caches them), so the flood is only app requests.
    for (const u of users) await t.tokens.exchange({ app: BENCH, userId: u });
    // At most FLOOD_CONNECTIONS requests at once: hundreds of simultaneous connections overflow a local listen
    // backlog (ECONNRESET on macOS). The default app limit (100/s, burst 200) is still far exceeded.
    const queue = users.flatMap((u) => Array.from({ length: each }, () => u));
    const results: { status: number; body: string; retryAfter: string | null }[] = [];
    const worker = async () => {
      for (let u = queue.shift(); u !== undefined; u = queue.shift()) {
        const r = await ping(u);
        results.push({ status: r.status, body: await r.text(), retryAfter: r.headers.get("retry-after") });
      }
    };
    await Promise.all(Array.from({ length: FLOOD_CONNECTIONS }, worker));
    const limited: { limit?: string; retryAfter: string | null }[] = [];
    for (const r of results) {
      if (r.status === 429) limited.push({ limit: (JSON.parse(r.body) as { error: { detail?: { limit?: string } } }).error.detail?.limit, retryAfter: r.retryAfter });
      else expect(r.status, r.body).toBe(200);
    }
    return limited;
  };

  beforeAll(async () => {
    await t.deploy("bench");
    await t.grantAll(BENCH);
  }, 120_000);

  // Per-caller buckets are per isolate (docs/design §8.1): exact on workerd's single isolate, so
  // only there is one caller's flood certain to meet its own limit before the app's (not with
  // CONFORMANCE_TOPOLOGY=split, whose two worker processes each count a caller).
  it.runIf(!remote && process.env.CONFORMANCE_TOPOLOGY !== "split")("limits one caller of an app before the app, so that other callers get through", async () => {
    const limited = await flood(["flood"], 150);
    expect(limited.length).toBeGreaterThan(0);
    expect(limited[0]).toEqual({ limit: "caller", retryAfter: expect.stringMatching(/^\d+$/) });
    expect((await ping("calm")).status).toBe(200);
  });

  it("limits an app's requests across callers and isolates", async () => {
    await new Promise((r) => setTimeout(r, 2500));
    const limited = await flood(["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8"], 50);
    expect(limited.length).toBeGreaterThan(0);
    expect(limited.every((l) => l.limit === "app" && Number(l.retryAfter) >= 1)).toBe(true);
  }, 60_000);
});

describe("limits", () => {
  // Cloudflare's Worker Loader enforces subRequests; on workerd the wrapper's own count does (docs/design §1).
  it("stops a worker over its subrequest limit with E_LIMIT_EXCEEDED", async () => {
    const r = await t.call(MAIN, "/limits/subrequests");
    const body = await r.text();
    expect(r.status, body).toBe(503);
    expect(JSON.parse(body).error.code).toBe("E_LIMIT_EXCEEDED");
  });

  // The wall clock ends at the response's headers: a stream may go on, but env.RS stops with the wall clock.
  it.runIf(process.env.CONFORMANCE_SLOW)("refuses env.RS after the wall clock with E_CONTEXT_EXPIRED, and keeps the bindings", async () => {
    const r = await t.call(MAIN, "/limits/late?ms=31000");
    expect(r.status).toBe(200);
    const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[1]).toEqual({ peer: { status: 503, code: "E_CONTEXT_EXPIRED" } });
    expect(lines[2]).toMatchObject({ sql: { ok: true } });
  }, 60_000);

  // Neither platform bounds an app's CPU; the gateway's wall clock does. On workerd a busy loop
  // holds the thread the gateway runs on, so this runs against remote targets only (docs/design §1).
  it.runIf(remote)("answers a busy loop past the wall clock with E_LIMIT_EXCEEDED", async () => {
    const r = await t.call(MAIN, "/limits/cpu");
    expect(r.status).toBe(503);
    expect(await errorCode(r)).toBe("E_LIMIT_EXCEEDED");
  }, 60_000);

  // The default policy: 10 timeouts or limit errors within 5 minutes, at most 3 from each caller. The requests wait
  // on a timer, so they miss the 30 s wall clock together and each round takes about 30 s on both targets. Probes
  // start after a cooldown of 5 minutes (the workerd target sets 2 s): without CONFORMANCE_SLOW, a remote target
  // checks the probes' place in the suspension only, and the app is resumed by hand.
  it("suspends an app after repeated wall-clock timeouts, and resumes it when its probes pass", async () => {
    const STALL = "conformance.stall";
    await t.deploy("stall");
    await t.grantAll(STALL);
    expect((await t.call(STALL, "/")).status).toBe(200);
    const stall = (users: string[]) => Promise.all(users.map((userId) => t.call(STALL, "/stall", { as: { userId } })));
    // One user's seven timeouts count three: with three other users, six of ten.
    for (const r of await stall([...Array(7).fill("same"), "u1", "u2", "u3"])) {
      expect(r.status).toBe(503);
      expect(await errorCode(r)).toBe("E_LIMIT_EXCEEDED");
    }
    const counted = await t.admin.getSuspension(STALL);
    expect(counted.suspended).toBeNull();
    expect(counted.strikes.filter((s) => s.kind === "timeout")).toHaveLength(10);
    expect(new Set(counted.strikes.map((s) => s.caller))).toEqual(new Set(["user:same", "user:u1", "user:u2", "user:u3"]));
    for (const r of await stall(["u4", "u5", "u6", "u7"])) expect(await errorCode(r)).toBe("E_LIMIT_EXCEEDED");
    const state = await t.admin.getSuspension(STALL);
    expect(state.suspended).toMatchObject({ level: 1, reason: { kind: "timeout", strikes: 10 }, probes: { passed: 0, running: 0, needed: 3 } });
    const suspended = state.suspended!;
    expect(suspended.retryAt).toBeGreaterThan(suspended.suspendedAt);
    // Other isolates see the suspension within the active pointer's TTL (about a second).
    const refused = await eventually(() => t.call(STALL, "/"), (r) => r.status === 503);
    expect(await errorCode(refused)).toBe("E_APP_SUSPENDED");

    if (target.name === "workerd" || process.env.CONFORMANCE_SLOW) {
      // After the cooldown, three requests run as probes and resume the app.
      await new Promise((r) => setTimeout(r, Math.max(0, suspended.retryAt! - Date.now()) + 1000));
      for (let i = 0; i < 3; i++) expect((await eventually(() => t.call(STALL, "/"), (r) => r.status === 200)).status).toBe(200);
      expect(await t.admin.getSuspension(STALL)).toEqual({ appId: STALL, suspended: null, strikes: [] });
      const audit = await t.admin.listAudit({ appId: STALL });
      expect(audit.items.filter((e) => e.actor.kind === "platform").map((e) => e.action)).toEqual(["app.suspend", "app.resume"]);
    } else {
      await t.admin.deleteSuspension(STALL);
      expect((await t.admin.getSuspension(STALL)).suspended).toBeNull();
    }
    expect((await eventually(() => t.call(STALL, "/"), (r) => r.status === 200)).status).toBe(200);
    const alerts = await eventually(() => t.admin.listLogs(STALL, { type: "alert" }), (p) => p.items.length >= 1);
    expect(alerts.items[0]).toMatchObject({ type: "alert", resource: "breaker", suspension: { level: 1 } });

    // A redeployment also clears the record (operator strikes stand in for more timeouts).
    const operator = createOperatorClient({ url: target.url, operatorKey: target.operatorKey });
    await operator.strike(t.tenantId, STALL, { kind: "restart" });
    expect((await operator.strike(t.tenantId, STALL, { kind: "restart" })).suspended).toMatchObject({ level: 1, reason: { kind: "restart", strikes: 2 } });
    await t.deploy("stall");
    expect(await t.admin.getSuspension(STALL)).toEqual({ appId: STALL, suspended: null, strikes: [] });
    expect((await eventually(() => t.call(STALL, "/"), (r) => r.status === 200)).status).toBe(200);
  }, process.env.CONFORMANCE_SLOW ? 600_000 : 180_000);
});
