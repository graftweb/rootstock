// The notes backend: each user's notes in the app's SQL database. The gateway has already checked the token and
// computed ctx.principal; the router checks scopes and the signed-in user, and the queries are scoped to that user.
import { defineWorker, requireUser, RootstockError, router } from "@graftweb/rootstock";
import type { Env } from "../rootstock-env";

const MAX_TEXT = 10_000;
const MAX_IMPORT = 5_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The lines of a body stream, as they arrive. */
async function* lines(body: ReadableStream<Uint8Array>, count: (n: number) => void): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    count(chunk.byteLength);
    rest += decoder.decode(chunk, { stream: true });
    const parts = rest.split("\n");
    rest = parts.pop() ?? "";
    yield* parts;
  }
  rest += decoder.decode();
  if (rest) yield rest;
}

const notes = router<Env>()
  .get("/notes", { scope: "notes.read", user: true }, async (_request, env, ctx) => {
    const { results } = await env.DB.prepare("SELECT id, text, created_at FROM notes WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").bind(requireUser(ctx)).all();
    return Response.json({ notes: results, via: ctx.principal.appId ?? null });
  })
  .post("/notes", { scope: "notes.write", user: true }, async (request, env, ctx) => {
    const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
    if (typeof body?.text !== "string" || !body.text.trim() || body.text.length > MAX_TEXT) throw new RootstockError("E_REQUEST_INVALID", "text: 1–10 000 characters");
    const row = await env.DB.prepare("INSERT INTO notes (user_id, text, created_at) VALUES (?, ?, ?) RETURNING id, text, created_at").bind(requireUser(ctx), body.text.trim(), Date.now()).first();
    return Response.json(row, { status: 201 });
  })
  // All of the user's notes as NDJSON, one line per note, written as it is read. ?pace=<ms> waits between lines
  // (at most 1 s), to watch the response stream.
  .get("/notes/export", { scope: "notes.read", user: true }, async (request, env, ctx) => {
    const pace = Math.min(1000, Math.max(0, Number(new URL(request.url).searchParams.get("pace")) || 0));
    const { results } = await env.DB.prepare("SELECT id, text, created_at FROM notes WHERE user_id = ? ORDER BY created_at, id").bind(requireUser(ctx)).all();
    const encoder = new TextEncoder();
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (i >= results.length) return controller.close();
        if (i > 0 && pace) await sleep(pace);
        controller.enqueue(encoder.encode(JSON.stringify(results[i++]) + "\n"));
      },
    });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
  })
  // Notes from an NDJSON body ({"text": "..."} per line), read as it arrives; at most 5 000 per request.
  .post("/notes/import", { scope: "notes.write", user: true }, async (request, env, ctx) => {
    const userId = requireUser(ctx);
    if (!request.body) throw new RootstockError("E_REQUEST_INVALID", 'send NDJSON lines of {"text": "..."}');
    let bytes = 0;
    const texts: string[] = [];
    for await (const line of lines(request.body, (n) => (bytes += n))) {
      if (!line.trim()) continue;
      let note: { text?: unknown } | null = null;
      try {
        note = JSON.parse(line) as { text?: unknown } | null;
      } catch {}
      if (typeof note?.text !== "string" || !note.text.trim() || note.text.length > MAX_TEXT) throw new RootstockError("E_REQUEST_INVALID", "line " + (texts.length + 1) + ': {"text": 1–10 000 characters}');
      if (texts.length === MAX_IMPORT) throw new RootstockError("E_REQUEST_INVALID", "at most " + MAX_IMPORT + " notes per import");
      texts.push(note.text.trim());
    }
    const now = Date.now();
    const insert = env.DB.prepare("INSERT INTO notes (user_id, text, created_at) VALUES (?, ?, ?)");
    for (let at = 0; at < texts.length; at += 100) await env.DB.batch(texts.slice(at, at + 100).map((t) => insert.bind(userId, t, now)));
    return Response.json({ imported: texts.length, bytes }, { status: 201 });
  })
  .delete("/notes/:id", { scope: "notes.write", user: true }, async (_request, env, ctx) => {
    const r = await env.DB.prepare("DELETE FROM notes WHERE id = ? AND user_id = ?").bind(Number(ctx.params.id), requireUser(ctx)).run();
    if (!r.meta.changes) throw new RootstockError("E_NOT_FOUND", "no such note");
    return new Response(null, { status: 204 });
  });

export default defineWorker<Env>({ fetch: notes.fetch });
