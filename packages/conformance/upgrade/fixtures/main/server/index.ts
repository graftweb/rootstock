// The upgrade drill's app: a plain worker (no SDK, so the same source builds with any CLI version) that exposes
// its bindings over HTTP and handles queue and cron events on the wire.
interface KvList {
  keys: { name: string }[];
  list_complete: boolean;
  cursor?: string;
}
interface Kv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { metadata?: unknown }): Promise<void>;
  getWithMetadata(key: string): Promise<{ value: string | null; metadata: unknown }>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<KvList>;
}
interface Blobs {
  put(key: string, body: ArrayBuffer, options?: { contentType?: string }): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream; size: number; contentType?: string } | null>;
  list(options?: { cursor?: string; limit?: number }): Promise<{ objects: { key: string; size: number }[]; truncated: boolean; cursor?: string }>;
}
interface Sql {
  prepare(sql: string): { bind(...v: unknown[]): Stmt } & Stmt;
  batch(s: Stmt[]): Promise<unknown>;
}
interface Stmt {
  all(): Promise<{ results: Record<string, unknown>[] }>;
  run(): Promise<unknown>;
}
interface Env {
  DB: Sql;
  CACHE: Kv;
  SHARED: Kv;
  FILES: Blobs;
  JOBS: { send(body: unknown, options?: { delaySeconds?: number }): Promise<unknown> };
  API_KEY?: string;
  RS: { app(id: string): { fetch(path: string): Promise<Response> } };
}

const EVENTS = "/__rootstock/events/";
const json = (body: unknown, status = 200) => Response.json(body, { status });

async function sha256(data: ArrayBuffer | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const q = (name: string) => url.searchParams.get(name);
    try {
      if (path === EVENTS + "queue" && method === "POST") {
        const event = (await request.json()) as { messages: { id: string; body: { kind: string; n: number }; attempts: number }[] };
        const retry: { id: string }[] = [];
        const healed = (await env.CACHE.get("drill:heal")) === "1";
        for (const m of event.messages) {
          if (m.body.kind === "fail" && !healed) retry.push({ id: m.id });
          else await env.DB.prepare("INSERT INTO received (id, kind, n, attempts) VALUES (?, ?, ?, ?)").bind(m.id, m.body.kind, m.body.n, m.attempts).run();
        }
        return json({ retry });
      }
      if (path === EVENTS + "scheduled" && method === "POST") {
        const event = (await request.json()) as { name: string; scheduledTime: number };
        await env.DB.prepare("INSERT INTO ticks (name, at) VALUES (?, ?)").bind(event.name, event.scheduledTime).run();
        return new Response(null, { status: 204 });
      }

      if (path === "/sql/seed" && method === "POST") {
        const from = Number(q("from")), n = Number(q("n"));
        const ins = env.DB.prepare("INSERT INTO items (id, name) VALUES (?, ?)");
        await env.DB.batch(Array.from({ length: n }, (_, i) => ins.bind(from + i, "item-" + (from + i))));
        return json({ ok: true });
      }
      if (path === "/sql") return json((await env.DB.prepare("SELECT id, name FROM items ORDER BY id").all()).results);
      if (path === "/received") return json((await env.DB.prepare("SELECT id, kind, n, attempts FROM received ORDER BY kind, n").all()).results);
      if (path === "/ticks") return json((await env.DB.prepare("SELECT name, at FROM ticks ORDER BY at").all()).results);

      // KV: seed a range, read one, list a page.
      if (path === "/kv/seed" && method === "POST") {
        const from = Number(q("from")), n = Number(q("n"));
        for (let i = from; i < from + n; i++) await env.CACHE.put("k/" + String(i).padStart(5, "0"), "v" + i + "-" + "x".repeat(i % 97), { metadata: { i } });
        return json({ ok: true });
      }
      if (path === "/kv/range") {
        const from = Number(q("from")), n = Number(q("n"));
        const out = [];
        for (let i = from; i < from + n; i++) {
          const key = "k/" + String(i).padStart(5, "0");
          out.push({ key, ...(await env.CACHE.getWithMetadata(key)) });
        }
        return json(out);
      }
      if (path.startsWith("/kv/") && method === "PUT") {
        await env.CACHE.put(decodeURIComponent(path.slice(4)), await request.text());
        return json({ ok: true });
      }
      if (path.startsWith("/kv/")) return json(await env.CACHE.getWithMetadata(decodeURIComponent(path.slice(4))));
      if (path === "/kv") {
        const r = await env.CACHE.list({ ...(q("cursor") ? { cursor: q("cursor")! } : {}), ...(q("prefix") ? { prefix: q("prefix")! } : {}) });
        return json({ keys: r.keys.map((k) => k.name), complete: r.list_complete, cursor: r.cursor ?? null });
      }
      if (path.startsWith("/shared/") && method === "PUT") {
        await env.SHARED.put(decodeURIComponent(path.slice(8)), await request.text());
        return json({ ok: true });
      }
      if (path.startsWith("/shared/")) return json({ value: await env.SHARED.get(decodeURIComponent(path.slice(8))) });

      // Blobs: put, the content's hash, a page of the list.
      if (path.startsWith("/blob/") && method === "PUT") {
        await env.FILES.put(decodeURIComponent(path.slice(6)), await request.arrayBuffer(), { contentType: request.headers.get("content-type") ?? "application/octet-stream" });
        return json({ ok: true });
      }
      if (path.startsWith("/blob/")) {
        const o = await env.FILES.get(decodeURIComponent(path.slice(6)));
        if (!o) return json({ found: false }, 404);
        return json({ size: o.size, contentType: o.contentType ?? null, sha256: await sha256(await new Response(o.body).arrayBuffer()) });
      }
      if (path === "/blobs") {
        const r = await env.FILES.list({ ...(q("cursor") ? { cursor: q("cursor")! } : {}) });
        return json({ keys: r.objects.map((o) => o.key + ":" + o.size), complete: !r.truncated, cursor: r.cursor ?? null });
      }

      if (path === "/queue" && method === "POST") {
        const { body, delaySeconds } = (await request.json()) as { body: unknown; delaySeconds?: number };
        await env.JOBS.send(body, delaySeconds ? { delaySeconds } : {});
        return json({ ok: true });
      }
      if (path === "/secret") return json({ sha256: env.API_KEY === undefined ? null : await sha256(env.API_KEY) });
      if (path === "/peer") {
        const r = await env.RS.app("drill.peer").fetch("/shared/" + encodeURIComponent(q("key") ?? ""));
        return json({ status: r.status, body: await r.json().catch(() => null) });
      }
      if (path === "/hello") return new Response("drill " + (q("v") ?? ""));
      return json({ error: { code: "E_NOT_FOUND", message: path } }, 404);
    } catch (e) {
      return json({ error: { code: (e as { code?: string }).code ?? "E_INTERNAL", message: String((e as Error).message ?? e) } }, 500);
    }
  },
};
