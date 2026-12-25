import { RootstockError } from "@graftweb/rootstock-protocol";

/*
 * Durable Object names. A binding's object is chosen from the props the gateway fixed when it
 * loaded the app, never from anything the app sends, so an app reaches only its own objects.
 */

export type ResourceType = "sql" | "kv" | "blob" | "queue";

/** An app's own resource. */
export function resourceObjectName(tenantId: string, appId: string, type: ResourceType, binding: string): string {
  return `app:${tenantId}:${appId}:${type}:${binding}`;
}

/** A shared resource of a tenant ("infra:<type>:<name>" in grants). */
export function sharedObjectName(tenantId: string, type: "kv" | "blob", name: string): string {
  return `shared:${tenantId}:${type}:${name}`;
}

/** An app's state object: resource decisions, secrets, queues and schedules. */
export function appStateObjectName(tenantId: string, appId: string): string {
  return `appstate:${tenantId}:${appId}`;
}

/** A binding name in env: an identifier, not one of the platform's own keys. */
export const BINDING_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** A shared resource name: "<namespace>/<name>", the namespace matching an app id prefix by convention. */
export const SHARED_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function checkBinding(name: string): void {
  if (!BINDING_PATTERN.test(name) || name === "RS" || name.startsWith("__rootstock")) {
    throw new RootstockError("E_MANIFEST_INVALID", `invalid binding name ${JSON.stringify(name)}`, { binding: name });
  }
}

export function checkSharedName(name: string): void {
  if (!SHARED_NAME_PATTERN.test(name)) {
    throw new RootstockError("E_MANIFEST_INVALID", `invalid shared resource name ${JSON.stringify(name)}`, { shared: name });
  }
}

const encoder = new TextEncoder();

export function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/** A KV or blob key: a non-empty string within the limit. Keys never become storage paths. */
export function checkKey(key: unknown, maxBytes: number): string {
  if (typeof key !== "string" || key.length === 0) {
    throw new RootstockError("E_INVALID_REQUEST", "a key must be a non-empty string");
  }
  if (byteLength(key) > maxBytes) {
    throw new RootstockError("E_PAYLOAD_TOO_LARGE", `key longer than ${maxBytes} bytes`, { maxBytes });
  }
  return key;
}

const UNITS: Record<string, number> = { "": 1, k: 1e3, m: 1e6, g: 1e9, t: 1e12, ki: 1024, mi: 1024 ** 2, gi: 1024 ** 3, ti: 1024 ** 4 };

/** "200MB" (decimal), "64MiB" (binary), "1024" or 1024: bytes. */
export function parseQuota(value: string | number): number {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) throw new RootstockError("E_MANIFEST_INVALID", `invalid quota ${value}`);
    return value;
  }
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*([kmgt]i?)?b?$/i.exec(value.trim());
  if (!match) throw new RootstockError("E_MANIFEST_INVALID", `invalid quota "${value}"`);
  return Math.floor(Number(match[1]) * UNITS[(match[2] ?? "").toLowerCase()]!);
}
