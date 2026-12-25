/** Header the gateway writes on every request it forwards to an app worker; inbound copies are stripped. */
export const PRINCIPAL_HEADER = "Rootstock-Principal";
/** Request id the gateway assigns; echoed in errors and logs. */
export const REQUEST_ID_HEADER = "Rootstock-Request-Id";
/** Every inbound header starting with this prefix (case-insensitive) is removed by the gateway. */
export const RESERVED_HEADER_PREFIX = "rootstock-";
/** Informational: the front-end version a Graft host proxy saw for the calling instance. Not used for authorization. */
export const APP_VERSION_HEADER = "Graft-App-Version";
/** Reserved path prefix for platform events (scheduled, queue). Only the platform reaches it. */
export const EVENTS_PATH = "/__rootstock/events/";

/** An app id: the same as the Graft manifest id. Lowercase letters, digits, "." and "-", 3–128 characters, no "--". */
export const APP_ID_PATTERN = /^(?!.*--)[a-z0-9][a-z0-9.-]{1,126}[a-z0-9]$/;
/** A draft of an app: "<appId>--draft-<n>", where <appId> matches APP_ID_PATTERN. A draft is an app of its own (own worker, data and grant). */
export const DRAFT_ID_PATTERN = /^(.+)--draft-([1-9][0-9]{0,8})$/;
/** A tenant id: lowercase letters, digits and "-", 1–63 characters. It is the first path segment on the gateway. */
export const TENANT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isAppId(id: string): boolean {
  return APP_ID_PATTERN.test(id) || draftBase(id) !== undefined;
}

/** The published app a draft belongs to, or undefined when `id` is not a draft id. */
export function draftBase(id: string): string | undefined {
  const base = DRAFT_ID_PATTERN.exec(id)?.[1];
  return base !== undefined && APP_ID_PATTERN.test(base) ? base : undefined;
}

/** Gateway URL layout: `<gateway>/<tenant>/<appId>/<path>`. */
export function appUrl(gateway: string, tenant: string, appId: string, path = "/"): string {
  const base = gateway.replace(/\/+$/, "");
  return `${base}/${tenant}/${appId}${path.startsWith("/") ? path : "/" + path}`;
}
