/*
 * Platform probe: one worker that exercises, on whichever runtime it is deployed to, every
 * platform capability the Rootstock server relies on, and reports each as a JSON check.
 *
 *   GET /probe              all synchronous checks (?only=a,b for some)
 *   GET /probe/alarm        arms a Durable Object alarm (fires after 2 s)
 *   GET /probe/alarm/check  reports whether that alarm fired
 *
 * The same source runs on workerd (wrangler dev / workerd serve) and on Cloudflare (wrangler deploy).
 */
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import APP from "./app.txt";

interface Env {
  LOADER: Loader;
  STORE: DurableObjectNamespace<Store>;
  BLOBS: R2Bucket;
}

interface Loader {
  load(code: WorkerCodeLike): LoadedWorker;
  get(id: string, code: () => WorkerCodeLike | Promise<WorkerCodeLike>): LoadedWorker;
}
interface LoadedWorker {
  getEntrypoint(name?: string | null, options?: { props?: unknown; limits?: Limits }): Fetcher;
}
interface Limits {
  cpuMs?: number;
  subRequests?: number;
}
interface WorkerCodeLike {
  compatibilityDate: string;
  mainModule: string;
  modules: Record<string, string>;
  env?: Record<string, unknown>;
  globalOutbound?: Fetcher | null;
  limits?: Limits;
}

interface Props {
  tenant: string;
  app: string;
}

type Exports = Record<string, (options: { props: unknown }) => Fetcher>;

const COMPAT_DATE = "2026-12-01";

export class Echo extends WorkerEntrypoint<Env, Props> {
  whoami(): Props {
    return this.ctx.props;
  }
  async wait(ms: number): Promise<void> {
    await scheduler.wait(ms);
  }
}

export class Egress extends WorkerEntrypoint<Env, Props> {
  override async fetch(request: Request): Promise<Response> {
    return Response.json({ via: "egress", props: this.ctx.props, method: request.method, url: request.url, body: await request.text() });
  }
}

/** Called from inside an app: loads a second app (app-to-app calls go through the platform). */
export class Nested extends WorkerEntrypoint<Env, Props> {
  async call(): Promise<string> {
    const exports = (this.ctx as unknown as { exports: Exports }).exports;
    const worker = loadApp(this.env, exports, "probe-nested:v1", { tenant: this.ctx.props.tenant, app: "nested" }, { globalOutbound: null });
    return (await worker.getEntrypoint().fetch("http://app/")).text();
  }
  /** Each level is a distinct app that stays in flight while it calls the next one. */
  async chain(depth: number): Promise<{ reached: number }> {
    const exports = (this.ctx as unknown as { exports: Exports }).exports;
    const worker = loadApp(this.env, exports, `probe-chain-${depth}:v1`, { tenant: this.ctx.props.tenant, app: `chain${depth}` }, {});
    return (await worker.getEntrypoint().fetch(`http://app/chain?depth=${depth}`)).json();
  }
}

export class Store extends DurableObject<Env> {
  counter(): number {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS t (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
    sql.exec("INSERT INTO t (k, v) VALUES (?, 1) ON CONFLICT (k) DO UPDATE SET v = v + 1", "a");
    return sql.exec<{ v: number }>("SELECT v FROM t WHERE k = ?", "a").one().v;
  }
  transactional(): string {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS u (k TEXT PRIMARY KEY)");
    try {
      this.ctx.storage.transactionSync(() => {
        sql.exec("INSERT INTO u (k) VALUES ('x')");
        throw new Error("rollback");
      });
    } catch {
      // expected
    }
    return sql.exec<{ n: number }>("SELECT count(*) AS n FROM u").one().n === 0 ? "rolled back" : "NOT rolled back";
  }
  async arm(ms: number): Promise<void> {
    await this.ctx.storage.put("armedAt", Date.now());
    await this.ctx.storage.delete("firedAt");
    await this.ctx.storage.setAlarm(Date.now() + ms);
  }
  override async alarm(): Promise<void> {
    await this.ctx.storage.put("firedAt", Date.now());
  }
  async alarmState(): Promise<{ armedAt?: number; firedAt?: number }> {
    return { armedAt: await this.ctx.storage.get<number>("armedAt"), firedAt: await this.ctx.storage.get<number>("firedAt") };
  }
  /** Point-in-time recovery: a bookmark, a later write, then a restore to the bookmark. */
  async pitrMark(): Promise<string> {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS p (n INTEGER)");
    this.ctx.storage.sql.exec("INSERT INTO p VALUES (1)");
    return this.ctx.storage.getCurrentBookmark();
  }
  pitrWrite(): number {
    this.ctx.storage.sql.exec("INSERT INTO p VALUES (2)");
    return this.pitrCount();
  }
  async pitrRestore(bookmark: string): Promise<string> {
    const undo = await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
    this.ctx.abort();
    return undo;
  }
  pitrCount(): number {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM p").one().n;
  }
  /** deleteAll() on a SQLite object: tables and the alarm. */
  async wipe(): Promise<{ tables: string[]; alarm: number | null }> {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS w (n INTEGER)");
    await this.ctx.storage.setAlarm(Date.now() + 3_600_000);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    const tables = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").toArray().map((r) => r.name);
    return { tables, alarm: await this.ctx.storage.getAlarm() };
  }
}

function loadApp(env: Env, exports: Exports, id: string, props: Props, extra: Partial<WorkerCodeLike>): LoadedWorker {
  return env.LOADER.get(id, () => ({
    compatibilityDate: COMPAT_DATE,
    mainModule: "app.js",
    modules: { "app.js": APP },
    env: {
      ECHO: exports.Echo!({ props }),
      NESTED: exports.Nested!({ props }),
    },
    globalOutbound: null,
    ...extra,
  }));
}

async function check(fn: () => Promise<unknown>): Promise<{ ok: boolean; result?: unknown; error?: string; ms: number }> {
  const t = performance.now();
  try {
    return { ok: true, result: await fn(), ms: Math.round(performance.now() - t) };
  } catch (e) {
    return { ok: false, error: String(e), ms: Math.round(performance.now() - t) };
  }
}

async function json(r: Response): Promise<unknown> {
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
}

/** Starts n distinct apps at once, each holding its request open for a while. */
async function concurrent(env: Env, exports: Exports, n: number, tag: string): Promise<unknown> {
  const runs = await Promise.allSettled(
    Array.from({ length: n }, (_, i) =>
      loadApp(env, exports, `probe-conc-${tag}-${i}:v1`, { tenant: "t", app: `c${i}` }, {})
        .getEntrypoint()
        .fetch("http://app/wait?ms=500")
        .then((r) => r.text()),
    ),
  );
  return {
    fulfilled: runs.filter((r) => r.status === "fulfilled").length,
    errors: [...new Set(runs.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : [])))],
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const exports = (ctx as unknown as { exports?: Exports }).exports;
    const store = env.STORE.get(env.STORE.idFromName("probe"));

    if (url.pathname === "/probe/alarm") {
      await store.arm(2000);
      return Response.json({ armed: true, check: "/probe/alarm/check after 2 s" });
    }
    if (url.pathname === "/probe/alarm/check") {
      return Response.json(await store.alarmState());
    }
    if (url.pathname !== "/probe") return new Response("GET /probe", { status: 404 });
    if (!exports) return Response.json({ ctxExports: false }, { status: 500 });

    const props: Props = { tenant: "acme", app: "notes" };
    const app = loadApp(env, exports, "probe-app:v1", props, {});
    const only = url.searchParams.get("only");
    const checks: Record<string, () => Promise<unknown>> = {
      loader: async () => (await app.getEntrypoint().fetch("http://app/")).text(),
      props: async () =>
        json(await app.getEntrypoint().fetch("http://app/props", { headers: { "Rootstock-Principal": '{"kind":"user","sub":"u1"}' } })),
      netNull: async () => json(await app.getEntrypoint().fetch("http://app/net")),
      egress: async () =>
        json(
          await loadApp(env, exports, "probe-egress:v1", props, { globalOutbound: exports.Egress!({ props }) })
            .getEntrypoint()
            .fetch("http://app/egress"),
        ),
      nested: async () => json(await app.getEntrypoint().fetch("http://app/nested")),
      chain6: async () => json(await app.getEntrypoint().fetch("http://app/chain?depth=6")),
      cpuLimitInCode: async () =>
        json(await loadApp(env, exports, "probe-cpu:v1", props, { limits: { cpuMs: 10 } }).getEntrypoint().fetch("http://app/cpu")),
      cpuLimitChunked: async () =>
        json(await loadApp(env, exports, "probe-cpu-chunked:v1", props, { limits: { cpuMs: 10 } }).getEntrypoint().fetch("http://app/cpu-chunked")),
      cpuLimitWithLoad: async () =>
        json(
          await env.LOADER.load({
            compatibilityDate: COMPAT_DATE,
            mainModule: "app.js",
            modules: { "app.js": APP },
            env: { ECHO: exports.Echo!({ props }), NESTED: exports.Nested!({ props }) },
            globalOutbound: null,
            limits: { cpuMs: 10 },
          })
            .getEntrypoint()
            .fetch("http://app/cpu"),
        ),
      cpuLimitOnEntrypoint: async () =>
        json(await app.getEntrypoint(null, { limits: { cpuMs: 10 } }).fetch("http://app/cpu")),
      subRequestLimit: async () =>
        json(await app.getEntrypoint(null, { limits: { subRequests: 3 } }).fetch("http://app/subrequests")),
      sql: async () => ({ counter: [await store.counter(), await store.counter()], transaction: await store.transactional() }),
      r2: async () => {
        const key = "probe/" + crypto.randomUUID();
        await env.BLOBS.put(key, "blob-bytes", { customMetadata: { a: "1" } });
        const got = await env.BLOBS.get(key);
        const text = await got?.text();
        const listed = (await env.BLOBS.list({ prefix: "probe/" })).objects.length;
        await env.BLOBS.delete(key);
        return { text, meta: got?.customMetadata, listed, afterDelete: (await env.BLOBS.head(key)) === null };
      },
      pitr: async () => {
        const object = env.STORE.get(env.STORE.idFromName("pitr-" + crypto.randomUUID()));
        const bookmark = await object.pitrMark();
        const before = await object.pitrWrite();
        const restore = await object.pitrRestore(bookmark).then(
          (undo) => ({ undo: typeof undo }),
          (e: unknown) => ({ aborted: String(e) }),
        );
        return { bookmark: typeof bookmark, before, restore, after: await object.pitrCount() };
      },
      deleteAll: async () => env.STORE.get(env.STORE.idFromName("wipe-" + crypto.randomUUID())).wipe(),
      concurrent4: async () => concurrent(env, exports, 4, "a"),
      concurrent5: async () => concurrent(env, exports, 5, "b"),
    };
    const report: Record<string, unknown> = { runtime: navigator.userAgent, ctxExports: Object.keys(exports).sort() };
    for (const [name, fn] of Object.entries(checks)) {
      if (only && !only.split(",").includes(name)) continue;
      report[name] = await check(fn);
    }
    return Response.json(report, { headers: { "cache-control": "no-store" } });
  },
} satisfies ExportedHandler<Env>;
