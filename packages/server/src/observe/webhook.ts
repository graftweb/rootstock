/*
 * The tenant's usage alerts: a webhook URL, its signing secret (sealed with the KEK) and the
 * rules, kept in the tenant's RegistryObject. Each app's observation object reads them (cached
 * for a while), checks them on every flush and signs its calls with the secret.
 */
import { METRICS, RootstockError, type UsageAlertRule, type UsageAlerts, type UsageAlertsInput } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import type { RegistryObject, StoredUsageAlerts } from "../control/registry.js";
import { openSecret, sealSecret } from "../infra/crypto.js";
import { isBlockedHost } from "../runtime/egress.js";

/** Most rules one tenant may have. */
export const MAX_RULES = 50;
const SECRET_NAME = "usage-alerts-webhook";

export interface WebhookConfig {
  url: string;
  secret: string;
  rules: UsageAlertRule[];
}

function registry(env: PlatformEnv, tenantId: string): DurableObjectStub<RegistryObject> {
  const ns = env.REGISTRY as unknown as DurableObjectNamespace<RegistryObject>;
  return ns.get(ns.idFromName(tenantId));
}

const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)).buffer;

/** The tenant's webhook with its secret opened, or null when it has none. */
export async function webhookConfig(env: PlatformEnv, tenantId: string): Promise<WebhookConfig | null> {
  const stored = (await registry(env, tenantId).usageAlerts()) as StoredUsageAlerts | null;
  if (!stored) return null;
  const secret = await openSecret(env.ROOTSTOCK_KEK, tenantId, "", SECRET_NAME, { iv: unb64(stored.iv), ciphertext: unb64(stored.ciphertext) });
  return { url: stored.url, secret, rules: stored.rules };
}

/** Hex HMAC-SHA256. */
export async function sign(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function invalid(message: string, detail?: Record<string, unknown>): RootstockError {
  return new RootstockError("E_INVALID_REQUEST", message, detail);
}

/** https anywhere public; http only to the local machine (development). */
export function checkWebhookUrl(raw: unknown): string {
  if (typeof raw !== "string") throw invalid("url must be a string");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid("url is not a URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol === "http:" && local) return url.href;
  if (url.protocol !== "https:" || isBlockedHost(url)) throw invalid("url must be https to a public host (http only for localhost)");
  return url.href;
}

export function parseRules(raw: unknown): UsageAlertRule[] {
  if (!Array.isArray(raw)) throw invalid("rules must be a list");
  if (raw.length > MAX_RULES) throw invalid("at most " + MAX_RULES + " rules");
  const ids = new Set<string>();
  return raw.map((r: Partial<UsageAlertRule>, i) => {
    const issue = (what: string) => invalid("rules[" + i + "]: " + what, { index: i });
    if (!r || typeof r.id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(r.id)) throw issue("id must be 1–64 letters, digits, '.', '_' or '-'");
    if (ids.has(r.id)) throw issue("id " + r.id + " appears twice");
    ids.add(r.id);
    if (r.appId !== undefined && typeof r.appId !== "string") throw issue("appId must be a string");
    if (!METRICS.includes(r.metric as never)) throw issue("metric must be one of " + METRICS.join(", "));
    if (r.window !== "1h" && r.window !== "1d") throw issue('window must be "1h" or "1d"');
    if (typeof r.threshold !== "number" || !Number.isFinite(r.threshold) || r.threshold <= 0) throw issue("threshold must be a positive number");
    return { id: r.id, ...(r.appId !== undefined ? { appId: r.appId } : {}), metric: r.metric!, window: r.window, threshold: r.threshold };
  });
}

function newSecret(): string {
  return "whsec_" + [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** GET, PUT and DELETE /v1/metrics/alerts. */
export async function handleAlerts(env: PlatformEnv, request: Request, tenantId: string): Promise<Response> {
  const reg = registry(env, tenantId);
  const shown = (s: StoredUsageAlerts, secret?: string): UsageAlerts => ({ url: s.url, rules: s.rules, updatedAt: s.updatedAt, ...(secret ? { secret } : {}) });
  if (request.method === "GET") {
    const stored = (await reg.usageAlerts()) as StoredUsageAlerts | null;
    if (!stored) throw new RootstockError("E_NOT_FOUND", "no usage alerts are configured");
    return Response.json(shown(stored));
  }
  if (request.method === "DELETE") {
    if (!((await reg.deleteUsageAlerts()) as boolean)) throw new RootstockError("E_NOT_FOUND", "no usage alerts are configured");
    return new Response(null, { status: 204 });
  }
  if (request.method !== "PUT") return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: "GET, PUT, DELETE" } });
  let body: Partial<UsageAlertsInput>;
  try {
    body = (await request.json()) as Partial<UsageAlertsInput>;
  } catch {
    throw invalid("the body must be JSON");
  }
  if (!body || typeof body !== "object") throw invalid("the body must be { url, rules }");
  const url = checkWebhookUrl(body.url);
  const rules = parseRules(body.rules);
  const before = (await reg.usageAlerts()) as StoredUsageAlerts | null;
  let secret: string | undefined;
  let sealed = before ? { iv: before.iv, ciphertext: before.ciphertext } : undefined;
  if (!sealed || body.rotateSecret === true) {
    secret = newSecret();
    const s = await sealSecret(env.ROOTSTOCK_KEK, tenantId, "", SECRET_NAME, secret);
    sealed = { iv: b64(s.iv), ciphertext: b64(s.ciphertext) };
  }
  const stored: StoredUsageAlerts = { url, rules, updatedAt: Date.now(), ...sealed };
  await reg.putUsageAlerts(stored);
  return Response.json(shown(stored, secret));
}
