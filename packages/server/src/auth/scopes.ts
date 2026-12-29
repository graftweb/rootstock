/*
 * Effective permissions: pure functions, no I/O. The gateway computes every principal's scopes
 * with these and nothing else.
 *
 * Ceiling entries (what a host asserted a user may do at most) are full names:
 *   "*"                    everything
 *   "app:<appId>:<scope>"  one scope of one app; <appId> or <scope> may be "*"
 *   "host:<scope>"         one host scope; <scope> may be "*"
 *   "role:<name>"          a named ceiling of the tenant, which the gateway expands (expandCeiling)
 */
import { AUTHORIZATION_REASON_ORDER } from "@graftweb/rootstock-protocol";
import type { AppGrant, AuthorizationReason, AuthRequests, Permission, RootstockManifest, ScopeDeclaration, ScopePrincipal } from "@graftweb/rootstock-protocol";

export const DEFAULT_SCOPE_PRINCIPALS: readonly ScopePrincipal[] = ["user", "app"];
export const SCOPE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const CEILING_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ROLE_PREFIX = "role:";

type Pattern = { kind: "all" } | { kind: "app"; app: string; scope: string } | { kind: "host"; scope: string };

function parseEntry(entry: string): Pattern | undefined {
  if (entry === "*") return { kind: "all" };
  const parts = entry.split(":");
  if (parts[0] === "app" && parts.length === 3 && parts[1] && parts[2]) return { kind: "app", app: parts[1], scope: parts[2] };
  if (parts[0] === "host" && parts.length === 2 && parts[1]) return { kind: "host", scope: parts[1] };
  return undefined;
}

function formatEntry(p: Pattern): string {
  return p.kind === "all" ? "*" : p.kind === "app" ? `app:${p.app}:${p.scope}` : `host:${p.scope}`;
}

function meetPart(a: string, b: string): string | undefined {
  return a === "*" ? b : b === "*" || a === b ? a : undefined;
}

function meet(a: Pattern, b: Pattern): Pattern | undefined {
  if (a.kind === "all") return b;
  if (b.kind === "all") return a;
  if (a.kind === "app" && b.kind === "app") {
    const app = meetPart(a.app, b.app);
    const scope = meetPart(a.scope, b.scope);
    return app !== undefined && scope !== undefined ? { kind: "app", app, scope } : undefined;
  }
  if (a.kind === "host" && b.kind === "host") {
    const scope = meetPart(a.scope, b.scope);
    return scope !== undefined ? { kind: "host", scope } : undefined;
  }
  return undefined;
}

/**
 * A space-separated scope string as a ceiling. Bare names are scopes of `targetAppId`; entries
 * that are neither app nor host scopes are dropped.
 */
export function normalizeCeiling(scope: string, targetAppId: string): string[] {
  const out = new Set<string>();
  for (const raw of scope.split(/\s+/)) {
    if (raw === "") continue;
    if (raw.startsWith(ROLE_PREFIX)) {
      if (CEILING_NAME.test(raw.slice(ROLE_PREFIX.length))) out.add(raw);
      continue;
    }
    const p = raw.includes(":") || raw === "*" ? parseEntry(raw) : SCOPE_NAME.test(raw) ? { kind: "app" as const, app: targetAppId, scope: raw } : undefined;
    if (p) out.add(formatEntry(p));
  }
  return [...out];
}

/** The named ceilings a ceiling refers to ("role:<name>" entries), by name. */
export function ceilingRoles(ceiling: readonly string[]): string[] {
  return ceiling.filter((e) => e.startsWith(ROLE_PREFIX)).map((e) => e.slice(ROLE_PREFIX.length));
}

/** A ceiling with its "role:<name>" entries replaced by those named ceilings' entries; an unknown name gives none. */
export function expandCeiling(ceiling: readonly string[], named: Record<string, readonly string[]>): string[] {
  const out = new Set<string>();
  for (const e of ceiling) {
    if (!e.startsWith(ROLE_PREFIX)) out.add(e);
    else for (const x of named[e.slice(ROLE_PREFIX.length)] ?? []) out.add(x);
  }
  return [...out];
}

/**
 * The entries of a named ceiling's definition, normalized: full names only (no bare scope names, no
 * "role:" entries: named ceilings do not nest). Throws a message for the first entry that is not one.
 */
export function parseNamedCeiling(scope: string): string[] {
  const out = new Set<string>();
  for (const raw of scope.split(/\s+/)) {
    if (raw === "") continue;
    const p = parseEntry(raw);
    if (!p) throw new Error(raw.startsWith(ROLE_PREFIX) ? `${raw}: named ceilings do not refer to other named ceilings` : `${raw} is not a full permission name (app:<appId>:<scope>, host:<scope> or *)`);
    out.add(formatEntry(p));
  }
  return [...out];
}

/** Entries both ceilings allow, with wildcards resolved ("app:a:*" ∩ "app:a:x" = "app:a:x"). */
export function intersectCeilings(a: string[], b: string[]): string[] {
  const out = new Set<string>();
  for (const x of a) {
    const px = parseEntry(x);
    if (!px) continue;
    for (const y of b) {
      const py = parseEntry(y);
      const m = py && meet(px, py);
      if (m) out.add(formatEntry(m));
    }
  }
  return [...out];
}

export function ceilingAllowsApp(ceiling: readonly string[], appId: string, scope: string): boolean {
  return ceiling.some((e) => {
    const p = parseEntry(e);
    return p !== undefined && (p.kind === "all" || (p.kind === "app" && (p.app === "*" || p.app === appId) && (p.scope === "*" || p.scope === scope)));
  });
}

export function ceilingAllowsHost(ceiling: readonly string[], scope: string): boolean {
  return ceiling.some((e) => {
    const p = parseEntry(e);
    return p !== undefined && (p.kind === "all" || (p.kind === "host" && (p.scope === "*" || p.scope === scope)));
  });
}

function resourceCovers(granted: string, resource: string): boolean {
  if (granted === resource || granted === "*") return true;
  const [gk, gname] = splitResource(granted);
  const [rk] = splitResource(resource);
  return gname === "*" && gk === rk;
}

function splitResource(resource: string): [string, string] {
  const i = resource.indexOf(":");
  return i < 0 ? [resource, ""] : [resource.slice(0, i), resource.slice(i + 1)];
}

/** Whether `perms` include `access` on `resource` (with the "*" wildcards of grants). */
export function permissionsAllow(perms: readonly Permission[] | undefined, resource: string, access: string): boolean {
  return (perms ?? []).some((p) => resourceCovers(p.resource, resource) && (p.access.includes(access) || p.access.includes("*")));
}

export function permissionsAllowApp(perms: readonly Permission[] | undefined, appId: string, scope: string): boolean {
  return permissionsAllow(perms, `app:${appId}`, scope);
}

export function permissionsAllowHost(perms: readonly Permission[] | undefined, scope: string): boolean {
  return permissionsAllow(perms, `host:${scope}`, "call");
}

/** Permissions (a consent) as ceiling entries. Non-app, non-host resources are dropped. */
export function permissionsToCeiling(perms: readonly Permission[]): string[] {
  const out = new Set<string>();
  for (const p of perms) {
    if (p.resource === "*") {
      if (p.access.includes("*")) out.add("*");
      continue;
    }
    const [kind, name] = splitResource(p.resource);
    if (kind === "app" && name) for (const a of p.access) out.add(`app:${name}:${a}`);
    if (kind === "host" && name && (p.access.includes("call") || p.access.includes("*"))) out.add(`host:${name}`);
  }
  return [...out];
}

/** The scopes a declaration offers to `who`. */
export function declaredScopes(decls: Record<string, ScopeDeclaration> | undefined, who: ScopePrincipal): string[] {
  return Object.entries(decls ?? {})
    .filter(([name, d]) => SCOPE_NAME.test(name) && (d.principals ?? DEFAULT_SCOPE_PRINCIPALS).includes(who))
    .map(([name]) => name);
}

export interface EffectiveInput {
  /** The scopes the target declares (manifest auth.scopes, or the host's scopes for aud "host"). */
  declared: Record<string, ScopeDeclaration> | undefined;
  /** Who the scopes go to: a user, an anonymous client, or an app with its own identity. */
  who: "user" | "anonymous" | "app";
  /** The user's ceiling (user, anonymous). */
  ceiling?: readonly string[];
  /**
   * The app the request comes through and its permissions: AppGrant.delegate for user and
   * anonymous, AppGrant.app for app. `self`: the app is the target (its own scopes need no grant).
   */
  via?: { permissions: readonly Permission[] | undefined; self: boolean };
  /** Also intersect with these consented permissions; null when a consent is required but there is none. */
  consent?: readonly Permission[] | null;
}

export interface Effective {
  scopes: string[];
  /** Scopes the ceiling allowed but the app's grant did not: E_SCOPE_NOT_GRANTED rather than E_FORBIDDEN. */
  notGranted: string[];
  /** Declared scopes that were taken away, each with the first step that took it: ceiling, grant, consent. */
  denied: Record<string, AuthorizationReason>;
  /** Declared scopes the target offers other kinds of caller only (its declaration's principals leave this one out). */
  notOffered: string[];
}

function effective(input: EffectiveInput, allowCeiling: (c: readonly string[], s: string) => boolean, allowPerms: (p: readonly Permission[] | undefined, s: string) => boolean): Effective {
  const denied: Record<string, AuthorizationReason> = {};
  const keep = (scopes: string[], reason: AuthorizationReason, allowed: (s: string) => boolean) =>
    scopes.filter((s) => {
      if (allowed(s)) return true;
      denied[s] = reason;
      return false;
    });
  let scopes = declaredScopes(input.declared, input.who);
  const notOffered = Object.keys(input.declared ?? {}).filter((name) => SCOPE_NAME.test(name) && !scopes.includes(name));
  if (input.who !== "app") scopes = keep(scopes, "ceiling", (s) => allowCeiling(input.ceiling ?? [], s));
  if (input.via && !input.via.self) {
    const perms = input.via.permissions;
    scopes = keep(scopes, "grant", (s) => allowPerms(perms, s));
  }
  if (input.consent !== undefined) {
    const consent = input.consent;
    scopes = keep(scopes, "consent", (s) => consent !== null && allowPerms(consent, s));
  }
  return { scopes, notGranted: Object.keys(denied).filter((s) => denied[s] === "grant"), denied, notOffered };
}

/** The reason to report for denied scopes, in AUTHORIZATION_REASON_ORDER, and the scopes it took. */
export function denialOf(denied: Record<string, AuthorizationReason>): { reason: AuthorizationReason; scopes: string[] } | undefined {
  const names = Object.keys(denied);
  for (const reason of AUTHORIZATION_REASON_ORDER) {
    const scopes = names.filter((s) => denied[s] === reason);
    if (scopes.length > 0) return { reason, scopes };
  }
  return undefined;
}

/** Effective scopes on an app: declared(target, who) ∩ ceiling ∩ the via app's grant ∩ consent. */
export function effectiveAppScopes(targetAppId: string, input: EffectiveInput): Effective {
  return effective(
    input,
    (c, s) => ceilingAllowsApp(c, targetAppId, s),
    (p, s) => permissionsAllowApp(p, targetAppId, s),
  );
}

/** Effective scopes on the host backend: the host's declared scopes ∩ ceiling ∩ grant ∩ consent. */
export function effectiveHostScopes(input: EffectiveInput): Effective {
  return effective(input, ceilingAllowsHost, permissionsAllowHost);
}

// ---- What a manifest asks for, and what a grant lacks ----

/**
 * Manifest permission strings as permissions: "app:<id>:<scope>", "host:<scope>",
 * "infra:<type>:<name>#r|rw", "net:<origin>". Same resources merge. Unknown strings are dropped.
 */
export function parsePermissionStrings(list: readonly string[] | undefined): Permission[] {
  const merged = new Map<string, Set<string>>();
  const add = (resource: string, access: string[]) => {
    const set = merged.get(resource) ?? new Set<string>();
    for (const a of access) set.add(a);
    merged.set(resource, set);
  };
  for (const s of list ?? []) {
    if (s.startsWith("app:")) {
      const i = s.lastIndexOf(":");
      if (i > 4) add(s.slice(0, i), [s.slice(i + 1)]);
    } else if (s.startsWith("host:") && s.length > 5) add(s, ["call"]);
    else if (s.startsWith("infra:")) {
      const [resource, mode] = s.split("#") as [string, string | undefined];
      add(resource, mode === "rw" ? ["r", "w"] : ["r"]);
    } else if (s.startsWith("net:") && s.length > 4) add(s, ["fetch"]);
  }
  return [...merged].map(([resource, access]) => ({ resource, access: [...access] }));
}

/** The part of `wanted` that `granted` does not cover. */
export function missingPermissions(wanted: readonly Permission[], granted: readonly Permission[] | undefined): Permission[] {
  const out: Permission[] = [];
  for (const w of wanted) {
    const access = w.access.filter((a) => !permissionsAllow(granted, w.resource, a));
    if (access.length > 0) out.push({ resource: w.resource, access });
  }
  return out;
}

/** Whether `path` is under the public prefix: "/hooks/" covers "/hooks/x"; "/hooks" covers "/hooks" and "/hooks/x". */
export function underPrefix(path: string, prefix: string): boolean {
  if (!prefix.startsWith("/")) return false;
  if (prefix.endsWith("/")) return path.startsWith(prefix);
  return path === prefix || path.startsWith(prefix + "/");
}

/** The public prefix of the manifest that covers `path` and that the grant allows, if any. */
export function publicPrefixFor(path: string, manifest: RootstockManifest, grant: AppGrant | undefined): string | undefined {
  return (manifest.auth?.public ?? []).find((p) => underPrefix(path, p) && permissionsAllow(grant?.app, `public:${p}`, "anonymous"));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** SHA-256 (hex) of the parts of a manifest a grant decides on: auth and egress. */
export async function manifestAuthHash(manifest: RootstockManifest): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(canonical({ auth: manifest.auth ?? {}, egress: manifest.egress ?? [] })));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function authRequests(manifest: RootstockManifest, grant: AppGrant | undefined): Promise<AuthRequests> {
  const app = parsePermissionStrings(manifest.auth?.requests?.app);
  const delegate = parsePermissionStrings(manifest.auth?.requests?.delegate);
  const offline = manifest.auth?.requests?.offline === true;
  const egress = manifest.egress ?? [];
  const pub = manifest.auth?.public ?? [];
  return {
    appId: manifest.id,
    version: manifest.version,
    manifestHash: await manifestAuthHash(manifest),
    requested: { app, delegate, offline, egress, public: pub },
    missing: {
      app: missingPermissions(app, grant?.app),
      delegate: missingPermissions(delegate, grant?.delegate),
      offline: offline && grant?.offline !== true,
      egress: egress.filter((o) => !permissionsAllow(grant?.app, `net:${o}`, "fetch")),
      public: pub.filter((p) => !permissionsAllow(grant?.app, `public:${p}`, "anonymous")),
    },
    ...(grant ? { grant } : {}),
  };
}
