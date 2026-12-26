/*
 * App origins (optional, ROOTSTOCK_APP_ORIGIN): every app also on a host name of its own,
 * "<key>.<domain>", where the key is derived from the tenant and app ids (appOriginKey in the
 * protocol). The key is a hash, so the gateway finds its app by deriving the keys of the apps it
 * knows: the tenants (registered issuers and ROOTSTOCK_ADMIN_KEYS) and, for the tenant whose part
 * matches, its apps. Both are cached in the isolate; a key that matches nothing triggers a refresh,
 * at most once per REFRESH_MS, so a new tenant or app answers on its origin within seconds.
 */
import { RootstockError, TENANT_KEY_LENGTH, appOriginKey, appOriginKeyOf, parseAppOriginTemplate, tenantOriginKey, type AppOriginTemplate } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";

/** Least time between two reloads of the same list after a miss. */
export const REFRESH_MS = 2_000;

export interface OriginLookup {
  tenantIds(): Promise<string[]>;
  appIds(tenantId: string): Promise<string[]>;
}

interface Index<T> {
  at: number;
  map: Map<string, T>;
  loading?: Promise<void>;
}

const templates = new Map<string, AppOriginTemplate>();
let tenants: Index<string> = { at: -Infinity, map: new Map() };
const apps = new Map<string, Index<string>>();

/** The parsed template of ROOTSTOCK_APP_ORIGIN, or undefined when app origins are off. A bad template fails every request. */
export function appOriginTemplate(env: PlatformEnv): AppOriginTemplate | undefined {
  const raw = env.ROOTSTOCK_APP_ORIGIN?.trim();
  if (!raw) return undefined;
  let t = templates.get(raw);
  if (!t) {
    try {
      t = parseAppOriginTemplate(raw);
    } catch (e) {
      throw new RootstockError("E_INTERNAL", "ROOTSTOCK_APP_ORIGIN is invalid", { cause: (e as Error).message });
    }
    templates.set(raw, t);
  }
  return t;
}

async function find(index: Index<string>, key: string, load: () => Promise<Map<string, string>>, now: number): Promise<string | undefined> {
  const hit = index.map.get(key);
  if (hit !== undefined) return hit;
  if (now - index.at < REFRESH_MS) {
    await index.loading;
    return index.map.get(key);
  }
  index.at = now;
  index.loading = load().then((map) => {
    index.map = map;
  });
  try {
    await index.loading;
  } catch (e) {
    index.at = -Infinity;
    throw e;
  }
  return index.map.get(key);
}

/**
 * The tenant and app a request's Host names, or undefined when the request is not for an app origin
 * (app origins are off, or the host is not under their domain). Any other name under the domain, a key
 * that matches no app included, is E_NOT_FOUND.
 */
export async function appForHost(env: PlatformEnv, host: string | null, lookup: OriginLookup, now = Date.now()): Promise<{ tenantId: string; appId: string } | undefined> {
  const template = appOriginTemplate(env);
  if (!template || !host) return undefined;
  const missing = () => new RootstockError("E_NOT_FOUND", "no app has this origin");
  const key = appOriginKeyOf(template, host);
  if (!key) {
    // Every name under the app origins' domain is an app's: the gateway itself is not served there.
    if (host.toLowerCase().endsWith(template.domain + (template.port ? ":" + template.port : ""))) throw missing();
    return undefined;
  }
  const tenantId = await find(tenants, key.slice(0, TENANT_KEY_LENGTH), async () => {
    const ids = await lookup.tenantIds();
    return new Map(await Promise.all(ids.map(async (id) => [await tenantOriginKey(id), id] as [string, string])));
  }, now);
  if (tenantId === undefined) throw missing();
  let index = apps.get(tenantId);
  if (!index) apps.set(tenantId, (index = { at: -Infinity, map: new Map() }));
  const appId = await find(index, key, async () => {
    const ids = await lookup.appIds(tenantId);
    return new Map(await Promise.all(ids.map(async (id) => [await appOriginKey(tenantId, id), id] as [string, string])));
  }, now);
  if (appId === undefined) throw missing();
  return { tenantId, appId };
}

/** Whether a Host is under the app origins' domain, where every name is an app's (no lookup). */
export function onAppOrigins(env: PlatformEnv, host: string | null): boolean {
  const template = appOriginTemplate(env);
  return Boolean(template && host && host.toLowerCase().endsWith(template.domain + (template.port ? ":" + template.port : "")));
}

/** Forget the isolate's caches (tests). */
export function resetAppOrigins(): void {
  tenants = { at: -Infinity, map: new Map() };
  apps.clear();
}

/** Only cookies with the __Host- prefix cross an app origin: they cannot be set for, or by, a parent domain. */
export const APP_COOKIE_PREFIX = "__Host-";

/** The Cookie header an app sees on its origin: its __Host- cookies, nothing else. */
export function appCookies(header: string | null): string | undefined {
  if (!header) return undefined;
  const kept = header
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c.startsWith(APP_COOKIE_PREFIX));
  return kept.length ? kept.join("; ") : undefined;
}

/**
 * What an app's response may do on its own origin: set __Host- cookies, and serve documents that
 * are not sandboxed. Other cookies are dropped: without the prefix a cookie could be scoped to the
 * parent domain and reach every other app. The app's own headers (CSP included) are kept.
 */
export function appOriginResponse(res: Response): Response {
  const out = new Response(res.body, res);
  const cookies = out.headers.getSetCookie().filter((c) => c.trimStart().startsWith(APP_COOKIE_PREFIX));
  out.headers.delete("set-cookie");
  for (const c of cookies) out.headers.append("set-cookie", c);
  out.headers.set("X-Content-Type-Options", "nosniff");
  return out;
}
