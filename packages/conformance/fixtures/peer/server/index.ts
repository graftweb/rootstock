// A second app: checks per-app isolation of bindings and what an app-to-app call looks like.
import { decodePrincipal, PRINCIPAL_HEADER, type KvStore } from "@graftweb/rootstock-protocol";

interface Env {
  CACHE: KvStore;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/whoami") {
      // ?hold=<ms> keeps the call in flight, so that concurrent calls overlap.
      const hold = Number(url.searchParams.get("hold") ?? 0);
      if (hold > 0) await new Promise((r) => setTimeout(r, Math.min(hold, 5_000)));
      return Response.json(decodePrincipal(request.headers.get(PRINCIPAL_HEADER) ?? ""));
    }
    if (url.pathname.startsWith("/kv/")) return Response.json({ ok: true, value: await env.CACHE.get(decodeURIComponent(url.pathname.slice(4))) });
    return Response.json({ error: { code: "E_NOT_FOUND", message: url.pathname } }, { status: 404 });
  },
};
