/*
 * describeInstall: what an app asks for, front end (graft.json) and backend (Rootstock's auth requests) together,
 * for one install decision. It only describes: the host still decides the Graft grant (the registry's decide) and
 * the Rootstock grant (PUT /v1/apps/{id}/grant) itself.
 */
import type { AppDescription, AuthRequests, Permission } from "@graftweb/rootstock-protocol";
import { FETCH_METHOD, TOKEN_METHOD } from "./wire.js";

/** The parts of a graft.json, or of Graft's resolved manifest, that describeInstall reads. */
export interface GraftManifestLike {
  id: string;
  version: string;
  name?: string;
  uses?: { methods?: string[]; events?: string[] };
  exports?: { methods?: string[]; events?: string[] };
  permissions?: { browser?: string[]; popups?: boolean; downloads?: boolean; forms?: boolean; modals?: boolean };
  storage?: { shared?: { name: string; access: "r" | "rw" }[]; quota?: string | number };
  csp?: Record<string, string[]>;
  /** In a graft.json; Graft's resolved manifest keeps it in extra. */
  backend?: { required?: boolean };
  extra?: Record<string, unknown>;
}

/** The parts of a Graft grant that describeInstall compares with, such as the previous version's. */
export interface GraftGrantLike {
  browser?: string[];
  popups?: boolean;
  downloads?: boolean;
  forms?: boolean;
  modals?: boolean;
  csp?: Record<string, string[]>;
  shared?: { name: string; access: "r" | "rw" }[];
  exports?: { methods?: string[]; events?: string[] };
}

export interface DescribeInstallInput {
  graft: GraftManifestLike;
  /** GET /v1/apps/{id}/auth-requests for the app's backend; absent when it has none. */
  rootstock?: AuthRequests;
  /** The Graft grant to compare with (the installed version's). Without it, Graft items have no granted flag. */
  graftGrant?: GraftGrantLike;
  /** Backend descriptions (GET /v1/apps/{id}/describe), for the descriptions of the scopes asked for. */
  backends?: AppDescription[];
}

export type InstallItemKind =
  | "uses"
  | "exports"
  | "browser"
  | "popups"
  | "downloads"
  | "forms"
  | "modals"
  | "shared"
  | "quota"
  | "csp"
  | "app"
  | "delegate"
  | "offline"
  | "egress"
  | "public";

export interface InstallItem {
  source: "graft" | "rootstock";
  kind: InstallItemKind;
  /** One line for a person: what the app may do. */
  label: string;
  /** More about it, such as the descriptions of the scopes. */
  detail?: string;
  /** Whether the current grant already has it; absent when there is nothing to compare with, or for calls the host allows per method. */
  granted?: boolean;
}

export interface InstallDescription {
  appId: string;
  version: string;
  name: string;
  items: InstallItem[];
  /** Things that do not fit together, such as a front end that calls a backend it does not have. */
  warnings: string[];
  /** Whether some item is not granted yet. */
  needsDecision: boolean;
  /** The same as Markdown, for an install dialog or a review. */
  markdown: string;
}

const ACCESS: Record<string, string> = { r: "read", rw: "read and write", w: "write" };

function matches(patterns: string[] | undefined, name: string): boolean {
  return (patterns ?? []).some((p) => p === name || p === "*" || (p.endsWith(".*") && name.startsWith(p.slice(0, -1))));
}

function permissionLabel(p: Permission, self: string, delegate: boolean): string {
  const access = p.access.join(", ");
  const [kind, ...rest] = p.resource.split(":");
  const name = rest.join(":");
  const all = p.access.includes("*");
  switch (kind) {
    case "app": {
      const whose = name === "*" ? "every app's backend" : name === self ? "its own backend" : "the backend of " + name;
      return (delegate ? "Act for the user on " : "Call ") + whose + (all ? ", with every scope" : ": " + access);
    }
    case "host":
      return (delegate ? "Act for the user on " : "Call ") + (name === "*" ? "every host API" : "the host API " + name);
    case "infra": {
      const [type, ...n] = name.split(":");
      if (type === "sql") {
        const [app, binding] = n.join(":").split("/");
        return "Read the SQL database " + binding + " of " + app;
      }
      return "Shared " + type + " " + n.join(":") + ": " + (p.access.includes("w") ? "read and write" : "read");
    }
    case "net":
      return "Fetch " + name + " from the backend";
    case "public":
      return "Serve " + name + " without credentials";
    default:
      return p.resource + ": " + access;
  }
}

function scopeDetail(p: Permission, backends: AppDescription[] | undefined): string | undefined {
  if (!p.resource.startsWith("app:") || !backends) return undefined;
  const d = backends.find((b) => b.appId === p.resource.slice(4));
  if (!d) return undefined;
  const names = p.access.includes("*") ? Object.keys(d.scopes) : p.access;
  const parts = names.flatMap((s) => (d.scopes[s]?.description ? [s + ": " + d.scopes[s]!.description] : []));
  return parts.length ? parts.join("; ") : undefined;
}

/** Whether a permission is missing from the grant: its resource is in missing with some of its access. */
function isMissing(p: Permission, missing: Permission[]): boolean {
  return missing.some((m) => m.resource === p.resource && m.access.some((a) => p.access.includes(a) || a === "*"));
}

function graftItems(m: GraftManifestLike, g: GraftGrantLike | undefined): InstallItem[] {
  const items: InstallItem[] = [];
  const has = g !== undefined;
  const item = (kind: InstallItemKind, label: string, granted?: boolean, detail?: string) => {
    const it: InstallItem = { source: "graft", kind, label };
    if (detail !== undefined) it.detail = detail;
    if (granted !== undefined) it.granted = granted;
    items.push(it);
  };
  for (const name of m.uses?.methods ?? []) item("uses", "Call " + name);
  for (const name of m.uses?.events ?? []) item("uses", "Listen to " + name);
  for (const name of m.exports?.methods ?? []) item("exports", "Offer the method " + name + " to others", has ? matches(g.exports?.methods, name) : undefined);
  for (const name of m.exports?.events ?? []) item("exports", "Send the event " + name, has ? matches(g.exports?.events, name) : undefined);
  const p = m.permissions ?? {};
  for (const name of p.browser ?? []) item("browser", "Browser permission: " + name, has ? (g.browser ?? []).includes(name) : undefined);
  for (const k of ["popups", "downloads", "forms", "modals"] as const) if (p[k]) item(k, { popups: "Open pop-ups", downloads: "Download files", forms: "Submit forms", modals: "Show dialogs" }[k], has ? g[k] === true : undefined);
  for (const s of m.storage?.shared ?? []) {
    const got = g?.shared?.find((x) => x.name === s.name);
    item("shared", "Shared files " + s.name + ": " + ACCESS[s.access], has ? !!got && (got.access === "rw" || s.access === "r") : undefined);
  }
  if (m.storage?.quota !== undefined) item("quota", "Storage up to " + m.storage.quota + (typeof m.storage.quota === "number" ? " bytes" : ""));
  for (const [dir, sources] of Object.entries(m.csp ?? {})) {
    for (const s of sources) item("csp", "Content Security Policy " + dir + " " + s, has ? (g.csp?.[dir] ?? []).includes(s) : undefined);
  }
  return items;
}

function rootstockItems(r: AuthRequests, self: string, backends: AppDescription[] | undefined): InstallItem[] {
  const items: InstallItem[] = [];
  const push = (kind: InstallItemKind, label: string, granted: boolean, detail?: string) => {
    const it: InstallItem = { source: "rootstock", kind, label, granted };
    if (detail !== undefined) it.detail = detail;
    items.push(it);
  };
  for (const p of r.requested.app) push("app", permissionLabel(p, self, false), !isMissing(p, r.missing.app), scopeDetail(p, backends));
  for (const p of r.requested.delegate) push("delegate", permissionLabel(p, self, true), !isMissing(p, r.missing.delegate), scopeDetail(p, backends));
  if (r.requested.offline) push("offline", "Act for the user while the user is away (offline consents)", !r.missing.offline);
  for (const o of r.requested.egress) push("egress", "Fetch " + o + " from the backend", !r.missing.egress.includes(o));
  for (const path of r.requested.public) push("public", "Serve " + path + " without credentials", !r.missing.public.includes(path));
  return items;
}

function markdown(d: Omit<InstallDescription, "markdown">, hasBackend: boolean): string {
  const line = (it: InstallItem) => "- " + it.label + (it.detail ? " (" + it.detail + ")" : "") + (it.granted === false ? " **(not granted yet)**" : "");
  const out = ["## " + d.name + " " + d.version, "", "`" + d.appId + "`", "", "### Front end (Graft)", ""];
  const front = d.items.filter((i) => i.source === "graft");
  out.push(...(front.length ? front.map(line) : ["- Nothing beyond running in its own origin"]));
  if (hasBackend) {
    const back = d.items.filter((i) => i.source === "rootstock");
    out.push("", "### Backend (Rootstock)", "", ...(back.length ? back.map(line) : ["- Nothing beyond its own resources"]));
  }
  if (d.warnings.length) out.push("", "### Warnings", "", ...d.warnings.map((w) => "- " + w));
  return out.join("\n") + "\n";
}

/**
 * One description of what an app asks for: its graft.json (or Graft's resolved manifest) and, when it has a
 * backend, Rootstock's auth requests. Items not in the current grants are marked; nothing is decided here.
 */
export function describeInstall(input: DescribeInstallInput): InstallDescription {
  const m = input.graft;
  const r = input.rootstock;
  const warnings: string[] = [];
  const backend = (m.backend ?? (m.extra?.backend as GraftManifestLike["backend"] | undefined)) ?? {};
  const callsBackend = matches(m.uses?.methods, FETCH_METHOD) || matches(m.uses?.methods, TOKEN_METHOD);
  if (r) {
    if (r.appId !== m.id) warnings.push("The backend is " + r.appId + ", not " + m.id + ": a front end and its backend share one app id.");
    else if (r.version !== m.version) warnings.push("The front end is version " + m.version + " and the backend " + r.version + ".");
    if (!callsBackend) warnings.push("The app has a backend, but its graft.json does not list " + FETCH_METHOD + " in uses.methods.");
  } else {
    if (backend.required) warnings.push("The app needs a backend (backend.required), and it has none.");
    else if (callsBackend) warnings.push("The app calls " + FETCH_METHOD + ", and it has no backend.");
  }
  if (matches(m.uses?.methods, TOKEN_METHOD)) warnings.push("The app asks for " + TOKEN_METHOD + ": with it, it calls the gateway directly, so the host must allow the gateway in its connect-src.");
  const items = [...graftItems(m, input.graftGrant), ...(r ? rootstockItems(r, m.id, input.backends) : [])];
  const d = { appId: m.id, version: m.version, name: m.name ?? m.id, items, warnings, needsDecision: items.some((i) => i.granted === false) };
  return { ...d, markdown: markdown(d, r !== undefined) };
}
