/*
 * The entries an app writes to its tenant's audit log with env.RS.audit: what the app says happened,
 * next to the platform's own entries. The platform fills in who (the app, and the user, chain and
 * request it acted for), so an app can record its business actions but cannot speak for anyone else.
 */
import { RootstockError } from "./errors.js";

/** What env.RS.audit takes. */
export interface AppAuditEntry {
  /** What happened, in the app's own terms: "invoice.approve". APP_AUDIT_ACTION_PATTERN. */
  action: string;
  /** What it was about: an invoice number, a user id. At most MAX_APP_AUDIT_TARGET characters. */
  target?: string;
  /** Facts worth keeping, as a JSON object. The whole entry has at most MAX_APP_AUDIT_BYTES as JSON. */
  detail?: Record<string, unknown>;
}

/** An app's action: letters, digits, "_" and "-", in dot-separated parts; at most 64 characters. */
export const APP_AUDIT_ACTION_PATTERN = /^(?=.{1,64}$)[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
export const MAX_APP_AUDIT_TARGET = 256;
/** Most bytes of an app's entry ({ action, target, detail }) as JSON. */
export const MAX_APP_AUDIT_BYTES = 4096;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** An entry as env.RS.audit takes it, its detail as JSON keeps it; E_REQUEST_INVALID for anything else. */
export function parseAppAuditEntry(v: unknown): AppAuditEntry {
  const invalid = (message: string, detail?: Record<string, unknown>) => new RootstockError("E_REQUEST_INVALID", "env.RS.audit: " + message, detail);
  if (!isObject(v)) throw invalid("the entry must be { action, target?, detail? }");
  if (typeof v.action !== "string" || !APP_AUDIT_ACTION_PATTERN.test(v.action)) throw invalid("action must be letters, digits, _ and - in dot-separated parts, at most 64 characters, such as \"invoice.approve\"");
  const out: AppAuditEntry = { action: v.action };
  if (v.target !== undefined) {
    if (typeof v.target !== "string" || v.target === "" || v.target.length > MAX_APP_AUDIT_TARGET) throw invalid("target must be a string of 1–" + MAX_APP_AUDIT_TARGET + " characters");
    out.target = v.target;
  }
  if (v.detail !== undefined) {
    let detail: unknown;
    try {
      detail = JSON.parse(JSON.stringify(v.detail));
    } catch {
      throw invalid("detail must be JSON");
    }
    if (!isObject(detail)) throw invalid("detail must be a JSON object");
    out.detail = detail;
  }
  const bytes = new TextEncoder().encode(JSON.stringify(out)).length;
  if (bytes > MAX_APP_AUDIT_BYTES) throw invalid("the entry has " + bytes + " bytes as JSON, over " + MAX_APP_AUDIT_BYTES, { bytes, limit: MAX_APP_AUDIT_BYTES });
  return out;
}
