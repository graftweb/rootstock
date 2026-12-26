// The upgrade drill's second app: reads the shared KV namespace for the first one.
interface Env {
  SHARED: { get(key: string): Promise<string | null> };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/shared/")) return Response.json({ value: await env.SHARED.get(decodeURIComponent(path.slice(8))) });
    return Response.json({ error: { code: "E_NOT_FOUND", message: path } }, { status: 404 });
  },
};
