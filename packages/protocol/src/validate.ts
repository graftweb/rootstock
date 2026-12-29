/**
 * Validation of rootstock.json: the JSON Schema (schema.ts), interpreted here for the subset it uses, plus the
 * checks a schema cannot express. No dependencies, so the CLI and the control plane run the same checks.
 */
import type { RootstockManifest } from "./manifest.js";
import { isAppId } from "./names.js";
import { SOURCE_DIR } from "./package.js";
import { manifestSchema } from "./schema.js";

export interface ManifestIssue {
  /** JSON pointer of the offending value ("" for the root). */
  path: string;
  message: string;
  severity: "error" | "warning";
}

export type ValidateResult = { ok: true; manifest: RootstockManifest; issues: ManifestIssue[] } | { ok: false; issues: ManifestIssue[] };

/** A JSON Schema, or a part of one. */
export type Schema = { readonly [key: string]: unknown };

const typeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const isObject = (v: unknown): v is Record<string, unknown> => typeOf(v) === "object";
const ptr = (base: string, key: string | number) => base + "/" + String(key).replace(/~/g, "~0").replace(/\//g, "~1");
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Check value against a schema of the subset manifestSchema uses. Returns error messages with their paths. */
export function checkSchema(schema: Schema, value: unknown, path = ""): ManifestIssue[] {
  const out: ManifestIssue[] = [];
  const err = (p: string, message: string) => out.push({ path: p, message, severity: "error" });
  if ("const" in schema && !equal(schema.const, value)) err(path, "must be " + JSON.stringify(schema.const));
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => equal(e, value))) err(path, "must be one of " + schema.enum.map((e) => JSON.stringify(e)).join(", "));
  if (typeof schema.type === "string") {
    const t = typeOf(value);
    if (!(t === schema.type || (schema.type === "number" && t === "integer"))) {
      err(path, "must be " + (schema.type === "object" || schema.type === "array" || schema.type === "integer" ? "an " : "a ") + schema.type);
      return out;
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = (schema.anyOf as Schema[]).some((s) => checkSchema(s, value, path).length === 0);
    if (!ok) err(path, "does not match any of the allowed forms");
  }
  if (Array.isArray(schema.allOf)) for (const s of schema.allOf as Schema[]) out.push(...checkSchema(s, value, path));
  if (isObject(schema.if)) {
    const branch = checkSchema(schema.if, value, path).length === 0 ? schema.then : schema.else;
    if (isObject(branch)) out.push(...checkSchema(branch, value, path));
  }
  if (typeof value === "string") {
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) err(path, "does not match " + schema.pattern);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) err(path, "is longer than " + schema.maxLength + " characters");
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) err(path, "must be at least " + schema.minimum);
    if (typeof schema.maximum === "number" && value > schema.maximum) err(path, "must be at most " + schema.maximum);
  }
  if (Array.isArray(value)) {
    if (schema.uniqueItems === true) {
      const seen = new Set<string>();
      value.forEach((x, i) => {
        const k = JSON.stringify(x);
        if (seen.has(k)) err(ptr(path, i), "is a duplicate");
        seen.add(k);
      });
    }
    if (isObject(schema.items)) value.forEach((x, i) => out.push(...checkSchema(schema.items as Schema, x, ptr(path, i))));
  }
  if (isObject(value)) {
    const props = isObject(schema.properties) ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? (schema.required as string[]) : []) if (!(key in value)) err(ptr(path, key), "is required");
    for (const [key, v] of Object.entries(value)) {
      if (isObject(schema.propertyNames)) for (const i of checkSchema(schema.propertyNames, key, ptr(path, key))) err(i.path, "name " + JSON.stringify(key) + " " + i.message);
      const sub = props[key];
      if (isObject(sub)) out.push(...checkSchema(sub, v, ptr(path, key)));
      else if (schema.additionalProperties === false) err(ptr(path, key), "is not a known field");
      else if (isObject(schema.additionalProperties)) out.push(...checkSchema(schema.additionalProperties, v, ptr(path, key)));
    }
  }
  return out;
}

const CRON_FIELD = /^(\*|\d+(-\d+)?)(\/\d+)?(,(\*|\d+(-\d+)?)(\/\d+)?)*$/;
const CRON_NAMED = /^[A-Za-z]{3}(-[A-Za-z]{3})?(,[A-Za-z]{3}(-[A-Za-z]{3})?)*$/;

/** Validate a parsed rootstock.json. Warnings do not make it invalid. */
export function validateManifest(value: unknown): ValidateResult {
  const issues = checkSchema(manifestSchema as unknown as Schema, value);
  const warn = (path: string, message: string) => issues.push({ path, message, severity: "warning" });
  const err = (path: string, message: string) => issues.push({ path, message, severity: "error" });
  if (isObject(value)) {
    const m = value as Partial<RootstockManifest>;
    if (typeof m.id === "string" && !isAppId(m.id) && !issues.some((i) => i.path === "/id")) err("/id", "is not a valid app id");
    m.schedules?.forEach((s, i) => {
      if (!isObject(s) || typeof s.cron !== "string") return;
      const fields = s.cron.split(" ");
      if (fields.length === 5 && !fields.every((f) => CRON_FIELD.test(f) || CRON_NAMED.test(f))) err(ptr("/schedules", i) + "/cron", "is not a five-field cron expression");
    });
    const names = new Set<string>();
    m.schedules?.forEach((s, i) => {
      if (isObject(s) && typeof s.name === "string") {
        if (names.has(s.name)) err(ptr("/schedules", i) + "/name", "is a duplicate");
        names.add(s.name);
      }
    });
    const bindings = new Map<string, string>();
    for (const key of Object.keys(isObject(m.resources) ? m.resources : {})) bindings.set(key, "/resources");
    m.secrets?.forEach((s, i) => {
      if (!isObject(s) || typeof s.name !== "string") return;
      if (bindings.has(s.name)) err(ptr("/secrets", i) + "/name", s.name + " is already a binding in " + bindings.get(s.name));
      bindings.set(s.name, "/secrets");
    });
    for (const key of Object.keys(isObject(m.vars) ? m.vars : {})) {
      if (bindings.has(key)) err(ptr("/vars", key), key + " is already a binding in " + bindings.get(key));
      bindings.set(key, "/vars");
    }
    if (bindings.has("RS")) err(bindings.get("RS")! + "/RS", "RS is reserved for the platform binding");
    const sqlDirs = Object.entries(isObject(m.resources) ? m.resources : {}).filter(([, r]) => isObject(r) && r.type === "sql" && !("readFrom" in r));
    const asked = isObject(m.auth) && isObject(m.auth.requests) && Array.isArray(m.auth.requests.app) ? m.auth.requests.app : [];
    for (const [name, r] of Object.entries(isObject(m.resources) ? m.resources : {})) {
      if (!isObject(r) || r.type !== "sql") continue;
      if (Array.isArray(r.exports) && r.exports.length === 0) err(ptr("/resources", name) + "/exports", "lists no table or view; leave it out to export nothing");
      const from = r.readFrom;
      if (!isObject(from) || typeof from.app !== "string") continue;
      if (!isAppId(from.app)) err(ptr("/resources", name) + "/readFrom/app", "is not a valid app id");
      else if (from.app === m.id) err(ptr("/resources", name) + "/readFrom/app", "is this app; use its own binding");
      else if (typeof from.binding === "string" && !asked.includes("infra:sql:" + from.app + "/" + from.binding + "#r")) {
        warn(ptr("/resources", name) + "/readFrom", "auth.requests.app should ask for infra:sql:" + from.app + "/" + from.binding + "#r, which the host must grant");
      }
    }
    if (sqlDirs.length > 1) {
      const dirs = new Set(sqlDirs.map(([, r]) => (r as { migrations?: string }).migrations ?? "migrations/"));
      if (dirs.size < sqlDirs.length) err("/resources", "each sql resource needs its own migrations directory");
    }
    if (typeof m.main === "string" && m.main.startsWith(SOURCE_DIR)) err("/main", "is under " + SOURCE_DIR + ", which is never loaded");
    for (const [name, r] of sqlDirs) {
      const dir = (r as { migrations?: unknown }).migrations;
      if (typeof dir === "string" && dir.startsWith(SOURCE_DIR)) err(ptr("/resources", name) + "/migrations", "is under " + SOURCE_DIR + ", which is never loaded");
    }
    const scopes = isObject(m.auth) && isObject(m.auth.scopes) ? Object.keys(m.auth.scopes) : [];
    for (const s of scopes) if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(s)) warn(ptr("/auth/scopes", s), "scope names are conventionally lowercase \"<resource>.<action>\"");
  }
  const failed = issues.some((i) => i.severity === "error");
  return failed ? { ok: false, issues } : { ok: true, manifest: value as RootstockManifest, issues };
}
