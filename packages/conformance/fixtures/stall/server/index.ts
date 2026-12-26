// An app that can be made to miss the wall clock: the circuit breaker suspends it after enough misses.
// It waits on a timer rather than spinning, so a workerd process stays responsive.
export default {
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/stall") await new Promise((resolve) => setTimeout(resolve, 120_000));
    return Response.json({ ok: true });
  },
};
