// The notes backend: each user's notes in the app's SQL database. The gateway has already checked the token and
// computed ctx.principal; the router checks scopes and the signed-in user, and the queries are scoped to that user.
import { defineWorker, requireUser, RootstockError, router } from "@graftweb/rootstock";
import type { Env } from "../rootstock-env";

const notes = router<Env>()
  .get("/notes", { scope: "notes.read", user: true }, async (_request, env, ctx) => {
    const { results } = await env.DB.prepare("SELECT id, text, created_at FROM notes WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").bind(requireUser(ctx)).all();
    return Response.json({ notes: results, via: ctx.principal.appId ?? null });
  })
  .post("/notes", { scope: "notes.write", user: true }, async (request, env, ctx) => {
    const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
    if (typeof body?.text !== "string" || !body.text.trim() || body.text.length > 10_000) throw new RootstockError("E_INVALID_REQUEST", "text: 1–10 000 characters");
    const row = await env.DB.prepare("INSERT INTO notes (user_id, text, created_at) VALUES (?, ?, ?) RETURNING id, text, created_at").bind(requireUser(ctx), body.text.trim(), Date.now()).first();
    return Response.json(row, { status: 201 });
  })
  .delete("/notes/:id", { scope: "notes.write", user: true }, async (_request, env, ctx) => {
    const r = await env.DB.prepare("DELETE FROM notes WHERE id = ? AND user_id = ?").bind(Number(ctx.params.id), requireUser(ctx)).run();
    if (!r.meta.changes) throw new RootstockError("E_NOT_FOUND", "no such note");
    return new Response(null, { status: 204 });
  });

export default defineWorker<Env>({ fetch: notes.fetch });
