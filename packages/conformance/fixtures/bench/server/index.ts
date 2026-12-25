// The benchmark fixture: one cheap endpoint per operation the benchmark times.
import type { BlobStore, KvStore, RootstockPlatform, SqlDatabase } from "@graftweb/rootstock-protocol";

interface Env {
  DB: SqlDatabase;
  CACHE: KvStore;
  FILES: BlobStore;
  RS: RootstockPlatform;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    switch (path) {
      case "/ping":
        return new Response("ok");
      case "/sql/seed": {
        const rows = Array.from({ length: 100 }, (_, i) => env.DB.prepare("INSERT OR REPLACE INTO items (id, name) VALUES (?, ?)").bind(i + 1, "item " + (i + 1)));
        await env.DB.batch(rows);
        return new Response("ok");
      }
      case "/sql/read":
        return Response.json(await env.DB.prepare("SELECT id, name FROM items WHERE id = ?").bind(42).first());
      case "/sql/write":
        return Response.json((await env.DB.prepare("UPDATE items SET name = ? WHERE id = ?").bind("renamed", 42).run()).meta.changes);
      case "/kv/put":
        await env.CACHE.put("bench", "value");
        return new Response("ok");
      case "/kv/get":
        return new Response(await env.CACHE.get("bench"));
      case "/blob/put":
        return Response.json(await env.FILES.put("one-mb", await request.arrayBuffer()));
      case "/blob/get": {
        const o = await env.FILES.get("one-mb");
        return new Response(o?.body ?? null);
      }
      case "/peer":
        return env.RS.app("conformance.peer").fetch("/whoami");
    }
    return new Response("not found", { status: 404 });
  },
};
