// The notes backend: each user's notes in the app's SQL database. The gateway has already checked the token and
// computed ctx.principal; the worker only checks scopes and scopes its queries to the user.
import { defineWorker } from "@graftweb/rootstock";
import type { SqlDatabase } from "@graftweb/rootstock-protocol";

interface Env {
  DB: SqlDatabase;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const error = (status: number, code: string, message: string) => json({ error: { code, message } }, status);

export default defineWorker<Env>({
  async fetch(request, env, ctx) {
    const p = ctx.principal;
    if (!p.userId) return error(401, "E_UNAUTHENTICATED", "notes belong to a user; sign in");
    const url = new URL(request.url);
    const can = (scope: string) => p.scopes.includes("*") || p.scopes.includes(scope);

    if (url.pathname === "/notes" && request.method === "GET") {
      if (!can("notes.read")) return error(403, "E_FORBIDDEN", "needs notes.read");
      const { results } = await env.DB.prepare("SELECT id, text, created_at FROM notes WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").bind(p.userId).all();
      return json({ notes: results, via: p.appId ?? null });
    }
    if (url.pathname === "/notes" && request.method === "POST") {
      if (!can("notes.write")) return error(403, "E_FORBIDDEN", "needs notes.write");
      const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
      if (typeof body?.text !== "string" || !body.text.trim() || body.text.length > 10_000) return error(400, "E_BAD_REQUEST", "text: 1–10 000 characters");
      const row = await env.DB.prepare("INSERT INTO notes (user_id, text, created_at) VALUES (?, ?, ?) RETURNING id, text, created_at").bind(p.userId, body.text.trim(), Date.now()).first();
      return json(row, 201);
    }
    const m = /^\/notes\/(\d+)$/.exec(url.pathname);
    if (m && request.method === "DELETE") {
      if (!can("notes.write")) return error(403, "E_FORBIDDEN", "needs notes.write");
      const r = await env.DB.prepare("DELETE FROM notes WHERE id = ? AND user_id = ?").bind(Number(m[1]), p.userId).run();
      return r.meta.changes ? new Response(null, { status: 204 }) : error(404, "E_NOT_FOUND", "no such note");
    }
    return error(404, "E_NOT_FOUND", "GET /notes, POST /notes, DELETE /notes/:id");
  },
});
