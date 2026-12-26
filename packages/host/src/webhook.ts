import type { WebhookEvent } from "@graftweb/rootstock-protocol";

/*
 * Checking a webhook call from Rootstock (usage alerts and the circuit breaker): Rootstock-Signature is
 * "t=<unix seconds>,v1=<hex HMAC-SHA256 of '<t>.<body>' with the secret>".
 */

/** Calls older or newer than this are refused, so a captured call cannot be replayed later. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/**
 * The event of a webhook request when its signature checks out with the secret, else throws.
 * Pass the request as received (its body is read), or the raw body and the signature header.
 * Calls are retried with the same Rootstock-Webhook-Id: handle each id once.
 */
export async function verifyWebhook(
  secret: string,
  input: Request | { body: string; signature: string | null },
  options: { now?: number; toleranceSeconds?: number } = {},
): Promise<WebhookEvent> {
  const body = input instanceof Request ? await input.text() : input.body;
  const header = input instanceof Request ? input.headers.get("rootstock-signature") : input.signature;
  const parts = Object.fromEntries((header ?? "").split(",").map((p) => p.trim().split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) throw new Error("no Rootstock-Signature");
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  if (Math.abs(now - t) > (options.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS)) throw new Error("the webhook signature is too old or from the future");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(t + "." + body)));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (!timingSafeEqual(expected, parts.v1)) throw new Error("the webhook signature does not match");
  return JSON.parse(body) as WebhookEvent;
}
