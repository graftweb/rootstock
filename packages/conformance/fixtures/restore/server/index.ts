// An app for point-in-time restore: a row and a KV key per item, written and listed.
interface Env {
  DB: { prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown> }; all<T>(): Promise<{ results: T[] }> } };
  CACHE: { put(key: string, value: string): Promise<void>; list(): Promise<{ keys: { name: string }[] }> };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const id = new URL(request.url).searchParams.get("id");
    if (request.method === "POST" && id) {
      await env.DB.prepare("INSERT INTO items (id) VALUES (?)").bind(id).run();
      await env.CACHE.put(id, "1");
    }
    const rows = (await env.DB.prepare("SELECT id FROM items ORDER BY id").all<{ id: string }>()).results.map((r) => r.id);
    const keys = (await env.CACHE.list()).keys.map((k) => k.name);
    return Response.json({ rows, keys });
  },
};
