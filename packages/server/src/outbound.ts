/*
 * The platform's own outbound requests (env.RS.host() to a hostUrl, granted egress, jwksUri, webhooks):
 * global fetch(), except for origins the operator routes to a service binding with
 * ROOTSTOCK_SERVICE_ORIGINS. On Cloudflare, that is how Rootstock reaches a host that is a Worker of
 * the same account: a fetch() to its *.workers.dev address is refused there (error 1042).
 */
import { RootstockError } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "./env.js";

let parsed: { raw: string; routes: Map<string, string> } | undefined;

/** ROOTSTOCK_SERVICE_ORIGINS: origin → binding name. E_INTERNAL when it is not that, so a typo shows. */
export function serviceOrigins(raw: string | undefined): Map<string, string> {
  if (!raw || raw.trim() === "") return new Map();
  if (parsed?.raw === raw) return parsed.routes;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new RootstockError("E_INTERNAL", "ROOTSTOCK_SERVICE_ORIGINS is not JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new RootstockError("E_INTERNAL", 'ROOTSTOCK_SERVICE_ORIGINS must be { "<origin>": "<binding>" }');
  const routes = new Map<string, string>();
  for (const [origin, binding] of Object.entries(value)) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new RootstockError("E_INTERNAL", "ROOTSTOCK_SERVICE_ORIGINS: " + origin + " is not an origin");
    }
    if (url.origin !== origin.replace(/\/$/, "") || typeof binding !== "string" || binding === "") {
      throw new RootstockError("E_INTERNAL", "ROOTSTOCK_SERVICE_ORIGINS: " + origin + " must be an origin (scheme, host, port) and name a binding");
    }
    routes.set(url.origin, binding);
  }
  parsed = { raw, routes };
  return routes;
}

/** fetch() for the platform's own requests: to the service binding of the request's origin, if one is configured. */
export function outboundFetch(env: PlatformEnv): typeof fetch {
  return (input, init) => {
    const routes = serviceOrigins(env.ROOTSTOCK_SERVICE_ORIGINS);
    if (routes.size === 0) return fetch(input, init);
    const request = new Request(input, init);
    const name = routes.get(new URL(request.url).origin);
    if (name === undefined) return fetch(request);
    const binding = (env as unknown as Record<string, unknown>)[name] as { fetch?: (r: Request) => Promise<Response> } | undefined;
    if (typeof binding?.fetch !== "function") throw new RootstockError("E_INTERNAL", "ROOTSTOCK_SERVICE_ORIGINS names " + name + ", which is not a service binding of the platform worker");
    return binding.fetch(request);
  };
}
