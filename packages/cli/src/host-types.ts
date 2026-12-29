/*
 * rootstock types --host-api: a HostClient type for env.RS.host(), from the OpenAPI document the host put
 * (PUT /v1/host-api), so that a worker's calls to the host are checked against the paths and methods the
 * host serves, and the JSON each one answers is typed. Types only: the cast `env.RS.host() as HostClient`
 * adds nothing to the worker at run time.
 */
import type { ApiDescription } from "@graftweb/rootstock-protocol";

/** Where types writes the host's types by default, in the source directory. */
export const HOST_TYPES_FILE = "rootstock-host.d.ts";

type Obj = Record<string, unknown>;

const METHODS = ["get", "put", "post", "delete", "patch", "head", "options"] as const;
const MAX_DEPTH = 24;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const key = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));
const doc = (text: unknown, pad: string) => (typeof text === "string" && text.trim() ? [pad + "/** " + text.trim().replace(/\s+/g, " ").replaceAll("*/", "*\\/") + " */"] : []);
const paren = (t: string) => (/[|&]/.test(t) ? "(" + t + ")" : t);
const pointer = (s: string) => decodeURIComponent(s).replaceAll("~1", "/").replaceAll("~0", "~");

/** A component of the document, by a local $ref such as "#/components/responses/NotFound". */
function resolve(root: Obj, ref: unknown, kind: string): Obj | undefined {
  const prefix = "#/components/" + kind + "/";
  if (typeof ref !== "string" || !ref.startsWith(prefix)) return undefined;
  const components = isObj(root.components) ? root.components : {};
  const group = isObj(components[kind]) ? components[kind] : {};
  const found = group[pointer(ref.slice(prefix.length))];
  return isObj(found) ? found : undefined;
}

/** The TypeScript type of a JSON Schema (OpenAPI 3.0 or 3.1); unknown for what it cannot express. */
export function schemaType(s: unknown, indent = "", depth = 0): string {
  if (!isObj(s) || depth > MAX_DEPTH) return "unknown";
  const next = (x: unknown) => schemaType(x, indent, depth + 1);
  let t: string;
  if (typeof s.$ref === "string") {
    const m = /^#\/components\/schemas\/(.+)$/.exec(s.$ref);
    t = m ? "HostSchemas[" + JSON.stringify(pointer(m[1]!)) + "]" : "unknown";
  } else if ("const" in s) t = JSON.stringify(s.const) ?? "unknown";
  else if (Array.isArray(s.enum)) t = s.enum.map((v) => JSON.stringify(v) ?? "unknown").join(" | ") || "never";
  else if (Array.isArray(s.oneOf) || Array.isArray(s.anyOf)) t = ((s.oneOf ?? s.anyOf) as unknown[]).map((x) => paren(next(x))).join(" | ") || "unknown";
  else if (Array.isArray(s.allOf)) t = s.allOf.map((x) => paren(next(x))).join(" & ") || "unknown";
  else if (Array.isArray(s.type)) t = s.type.map((type) => paren(next({ ...s, type }))).join(" | ") || "unknown";
  else if (s.type === "string") t = "string";
  else if (s.type === "number" || s.type === "integer") t = "number";
  else if (s.type === "boolean") t = "boolean";
  else if (s.type === "null") t = "null";
  else if (s.type === "array") t = paren(next(s.items)) + "[]";
  else if (s.type === "object" || (s.type === undefined && isObj(s.properties))) t = objectType(s, indent, depth);
  else t = "unknown";
  return s.nullable === true && t !== "unknown" ? paren(t) + " | null" : t;
}

function objectType(s: Obj, indent: string, depth: number): string {
  const extra = s.additionalProperties;
  if (!isObj(s.properties)) return "Record<string, " + (isObj(extra) ? schemaType(extra, indent, depth + 1) : extra === false ? "never" : "unknown") + ">";
  const required = new Set(Array.isArray(s.required) ? s.required.filter((x): x is string => typeof x === "string") : []);
  const inner = indent + "  ";
  const lines: string[] = [];
  for (const [name, p] of Object.entries(s.properties)) {
    lines.push(...doc(isObj(p) ? p.description : undefined, inner), inner + key(name) + (required.has(name) ? "" : "?") + ": " + schemaType(p, inner, depth + 1) + ";");
  }
  return lines.length ? "{\n" + lines.join("\n") + "\n" + indent + "}" : "{}";
}

const JSON_TYPE = /^application\/(?:[\w.-]+\+)?json(?:;|$)/;

/** The JSON schema of a request body or a response, if it has JSON content (true: any JSON). */
function jsonSchema(root: Obj, v: unknown, kind: "requestBodies" | "responses"): unknown {
  const o = isObj(v) && typeof v.$ref === "string" ? resolve(root, v.$ref, kind) : v;
  if (!isObj(o) || !isObj(o.content)) return undefined;
  for (const [type, media] of Object.entries(o.content)) if (JSON_TYPE.test(type) && isObj(media)) return media.schema ?? true;
  return undefined;
}

/** What an operation answers: the type of the JSON of its first 2xx response. */
function responseType(root: Obj, op: Obj): string {
  const responses = isObj(op.responses) ? op.responses : {};
  const code = Object.keys(responses).filter((c) => /^2(\d\d|XX)$/i.test(c)).sort()[0];
  if (code === undefined) return "unknown";
  const schema = jsonSchema(root, responses[code], "responses");
  if (schema === undefined) return code === "204" ? "undefined" : "unknown";
  return schemaType(schema, "    ");
}

/** "/users/{id}" as a template literal type, `/users/${string}`; a path without parameters as a string literal. */
function pathType(path: string): string {
  const parts = path.split(/\{[^}]*\}/);
  if (parts.length === 1) return JSON.stringify(path);
  return "`" + parts.map((p) => p.replace(/[\\`]|\$(?=\{)/g, "\\$&")).join("${string}") + "`";
}

/** The declaration file for the host's API; undefined for a Markdown description, which has no types. */
export function generateHostTypes(api: ApiDescription): string | undefined {
  if (api.format !== "openapi") return undefined;
  const root = api.document;
  const routes: string[] = [];
  const overloads: string[] = [];
  const paths = isObj(root.paths) ? root.paths : {};
  for (const [path, item] of Object.entries(paths)) {
    if (!path.startsWith("/") || !isObj(item)) continue;
    for (const method of METHODS) {
      const op = item[method];
      if (!isObj(op)) continue;
      const name = JSON.stringify(method.toUpperCase() + " " + path);
      const body = jsonSchema(root, op.requestBody, "requestBodies");
      const about = doc(op.summary ?? op.description, "  ");
      routes.push(...about, "  " + name + ": {", "    request: " + (body === undefined ? "undefined" : schemaType(body, "    ")) + ";", "    response: " + responseType(root, op) + ";", "  };");
      const verb = JSON.stringify(method.toUpperCase()) + " | " + JSON.stringify(method);
      const init = method === "get" ? "init?: HostInit<" + verb + ">" : "init: HostInit<" + verb + "> & { method: " + verb + " }";
      overloads.push(...about, "  fetch(input: HostPath<" + pathType(path) + ">, " + init + "): Promise<HostResponse<HostApi[" + name + "][\"response\"]>>;");
    }
  }
  const components = isObj(root.components) && isObj(root.components.schemas) ? root.components.schemas : {};
  const schemas: string[] = [];
  for (const [name, s] of Object.entries(components)) schemas.push(...doc(isObj(s) ? s.description : undefined, "  "), "  " + key(name) + ": " + schemaType(s, "  ") + ";");
  const info = isObj(root.info) ? root.info : {};
  const title = [info.title, info.version].filter((x) => typeof x === "string" && x !== "").join(" ");
  return [
    "// Generated by rootstock types --host-api from the host's OpenAPI document" + (title ? " (" + title + ")" : "") + ". Do not edit: run it again when the host's API changes.",
    "",
    "/** The schemas of the host's API (components.schemas). */",
    "export interface HostSchemas {",
    ...schemas,
    "}",
    "",
    "/** Each operation of the host's API: the JSON body it takes (request) and the JSON it answers (response). */",
    "export interface HostApi {",
    ...routes,
    "}",
    "",
    "/** A path of the host's API, with or without a query, or a URL ending in it (the origin is ignored). */",
    "export type HostPath<P extends string> = P | `${P}?${string}` | `${string}://${string}${P}` | `${string}://${string}${P}?${string}`;",
    "export type HostInit<M extends string> = Omit<RequestInit, \"method\"> & { method?: M };",
    "/** A Response whose json() is what the operation answers. */",
    "export type HostResponse<T> = Omit<Response, \"json\"> & { json(): Promise<T> };",
    "",
    "/**",
    " * env.RS.host(), typed: `const host = env.RS.host() as HostClient` (or env.RS.host({ as: \"app\" }) as HostClient).",
    " * A call the document does not describe takes the last overload, untyped.",
    " */",
    "export interface HostClient {",
    ...overloads,
    "  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;",
    "}",
    "",
  ].join("\n");
}
