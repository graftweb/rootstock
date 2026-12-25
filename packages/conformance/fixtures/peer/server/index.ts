// A second app: checks per-app isolation of bindings and what an app-to-app call looks like.
import { decodePrincipal, PRINCIPAL_HEADER, type KvStore } from "@graftweb/rootstock-protocol";

interface Env {
  CACHE: KvStore;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/whoami") return Response.json(decodePrincipal(request.headers.get(PRINCIPAL_HEADER) ?? ""));
    if (url.pathname.startsWith("/kv/")) return Response.json({ ok: true, value: await env.CACHE.get(decodeURIComponent(url.pathname.slice(4))) });
    return Response.json({ error: { code: "E_NOT_FOUND", message: url.pathname } }, { status: 404 });
  },
};
