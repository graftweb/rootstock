/*
 * The Cloudflare data center this code runs in. A Durable Object runs in one place for good, and its own outbound
 * requests leave from there: cdn-cgi/trace names it (colo=). For diagnosis only (GET /v1/tenants/{id}/placement);
 * it is asked on Cloudflare only.
 */
let cached: Promise<string | null> | undefined;

export function colo(): Promise<string | null> {
  cached ??= fetch("https://www.cloudflare.com/cdn-cgi/trace")
    .then((r) => r.text())
    .then((text) => /^colo=([A-Z]{3})$/m.exec(text)?.[1] ?? null)
    .catch(() => {
      cached = undefined;
      return null;
    });
  return cached;
}

/** The data center of an incoming request on Cloudflare (request.cf.colo); undefined elsewhere. */
export function requestColo(request: Request): string | undefined {
  const c = (request as { cf?: { colo?: unknown } }).cf?.colo;
  return typeof c === "string" && /^[A-Z]{3}$/.test(c) ? c : undefined;
}
