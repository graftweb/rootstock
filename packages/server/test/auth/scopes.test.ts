import { describe, expect, it } from "vitest";
import type { AppGrant, RootstockManifest } from "@graftweb/rootstock-protocol";
import {
  ceilingRoles,
  denialOf,
  expandCeiling,
  parseNamedCeiling,
  authRequests,
  ceilingAllowsApp,
  ceilingAllowsHost,
  declaredScopes,
  effectiveAppScopes,
  effectiveHostScopes,
  intersectCeilings,
  missingPermissions,
  normalizeCeiling,
  parsePermissionStrings,
  permissionsAllow,
  permissionsToCeiling,
  publicPrefixFor,
  underPrefix,
} from "../../src/auth/scopes.js";

const decl = { read: {}, write: { principals: ["user" as const] }, reindex: { principals: ["app" as const, "host" as const] }, status: { principals: ["anonymous" as const, "user" as const] } };

describe("ceilings", () => {
  it("normalizes bare names to the target and drops junk", () => {
    expect(normalizeCeiling("read  app:x:send host:profile.read infra:kv:a bad:name *", "t")).toEqual(["app:t:read", "app:x:send", "host:profile.read", "*"]);
    expect(normalizeCeiling("", "t")).toEqual([]);
    expect(normalizeCeiling("app:x", "t")).toEqual([]);
  });
  it("intersects with wildcards", () => {
    expect(intersectCeilings(["*"], ["app:t:read"])).toEqual(["app:t:read"]);
    expect(intersectCeilings(["app:t:*", "host:*"], ["app:t:read", "app:u:read", "host:p"])).toEqual(["app:t:read", "host:p"]);
    expect(intersectCeilings(["app:*:read"], ["app:t:*"])).toEqual(["app:t:read"]);
    expect(intersectCeilings(["app:t:read"], ["host:read"])).toEqual([]);
  });
  it("matches app and host scopes", () => {
    expect(ceilingAllowsApp(["app:t:*"], "t", "x")).toBe(true);
    expect(ceilingAllowsApp(["app:t:*"], "u", "x")).toBe(false);
    expect(ceilingAllowsApp(["*"], "u", "x")).toBe(true);
    expect(ceilingAllowsApp(["host:*"], "u", "x")).toBe(false);
    expect(ceilingAllowsHost(["host:a"], "a")).toBe(true);
    expect(ceilingAllowsHost(["app:*:*"], "a")).toBe(false);
  });
  it("turns consented permissions into a ceiling", () => {
    expect(permissionsToCeiling([{ resource: "app:t", access: ["read", "*"] }, { resource: "host:p", access: ["call"] }, { resource: "infra:kv:x", access: ["r"] }, { resource: "*", access: ["*"] }])).toEqual([
      "app:t:read",
      "app:t:*",
      "host:p",
      "*",
    ]);
  });
});

describe("permissions", () => {
  it("matches resources and access with wildcards", () => {
    expect(permissionsAllow([{ resource: "app:t", access: ["read"] }], "app:t", "read")).toBe(true);
    expect(permissionsAllow([{ resource: "app:t", access: ["read"] }], "app:t", "write")).toBe(false);
    expect(permissionsAllow([{ resource: "app:*", access: ["*"] }], "app:t", "write")).toBe(true);
    expect(permissionsAllow([{ resource: "app:*", access: ["*"] }], "host:x", "call")).toBe(false);
    expect(permissionsAllow([{ resource: "*", access: ["*"] }], "host:x", "call")).toBe(true);
    expect(permissionsAllow(undefined, "app:t", "read")).toBe(false);
  });
  it("parses manifest permission strings and merges resources", () => {
    expect(parsePermissionStrings(["app:com.a.b:send", "app:com.a.b:read", "host:profile.read", "infra:kv:shared/x#rw", "infra:blob:y", "net:https://api.x", "nonsense", "app:"])).toEqual([
      { resource: "app:com.a.b", access: ["send", "read"] },
      { resource: "host:profile.read", access: ["call"] },
      { resource: "infra:kv:shared/x", access: ["r", "w"] },
      { resource: "infra:blob:y", access: ["r"] },
      { resource: "net:https://api.x", access: ["fetch"] },
    ]);
  });
  it("lists what a grant lacks", () => {
    expect(missingPermissions([{ resource: "app:a", access: ["x", "y"] }, { resource: "host:p", access: ["call"] }], [{ resource: "app:a", access: ["x"] }])).toEqual([
      { resource: "app:a", access: ["y"] },
      { resource: "host:p", access: ["call"] },
    ]);
  });
});

describe("named ceilings", () => {
  it("keep role:<name> entries in a ceiling and expand them", () => {
    const c = normalizeCeiling("role:sales role:bad/name read role:", "t");
    expect(c).toEqual(["role:sales", "app:t:read"]);
    expect(ceilingRoles(c)).toEqual(["sales"]);
    expect(expandCeiling(c, { sales: ["app:a:x", "app:t:read"] })).toEqual(["app:a:x", "app:t:read"]);
    expect(expandCeiling(["role:gone", "host:p"], {})).toEqual(["host:p"]);
  });
  it("are defined in full names, without other named ceilings", () => {
    expect(parseNamedCeiling(" app:a:x  host:*  app:a:x * ")).toEqual(["app:a:x", "host:*", "*"]);
    expect(() => parseNamedCeiling("read")).toThrow(/full permission name/);
    expect(() => parseNamedCeiling("role:x")).toThrow(/do not refer/);
  });
});

describe("declared scopes", () => {
  it("defaults principals to user and app", () => {
    expect(declaredScopes(decl, "user")).toEqual(["read", "write", "status"]);
    expect(declaredScopes(decl, "app")).toEqual(["read", "reindex"]);
    expect(declaredScopes(decl, "anonymous")).toEqual(["status"]);
    expect(declaredScopes(decl, "host")).toEqual(["reindex"]);
    expect(declaredScopes({ "bad name": {} }, "user")).toEqual([]);
  });
});

describe("effective app scopes", () => {
  it("own front end: declared ∩ ceiling, no grant needed", () => {
    expect(effectiveAppScopes("t", { declared: decl, who: "user", ceiling: ["*"], via: { permissions: undefined, self: true } }).scopes).toEqual(["read", "write", "status"]);
    expect(effectiveAppScopes("t", { declared: decl, who: "user", ceiling: ["app:t:read"], via: { permissions: undefined, self: true } }).scopes).toEqual(["read"]);
  });
  it("another app: ∩ its delegable grant, reporting what the grant lacks", () => {
    const e = effectiveAppScopes("t", { declared: decl, who: "user", ceiling: ["*"], via: { permissions: [{ resource: "app:t", access: ["read"] }], self: false } });
    expect(e).toEqual({ scopes: ["read"], notGranted: ["write", "status"], denied: { write: "grant", status: "grant" }, notOffered: ["reindex"] });
    expect(effectiveAppScopes("t", { declared: decl, who: "user", ceiling: ["*"], via: { permissions: undefined, self: false } }).scopes).toEqual([]);
  });
  it("no source app: declared ∩ ceiling", () => {
    expect(effectiveAppScopes("t", { declared: decl, who: "user", ceiling: ["app:t:write", "app:u:read"] }).scopes).toEqual(["write"]);
  });
  it("app identity ignores the ceiling and uses appPermissions", () => {
    expect(effectiveAppScopes("t", { declared: decl, who: "app", via: { permissions: [{ resource: "app:t", access: ["*"] }], self: false } }).scopes).toEqual(["read", "reindex"]);
    expect(effectiveAppScopes("t", { declared: decl, who: "app", via: { permissions: [], self: true } }).scopes).toEqual(["read", "reindex"]);
  });
  it("anonymous clients get only anonymous scopes", () => {
    expect(effectiveAppScopes("t", { declared: decl, who: "anonymous", ceiling: ["*"] }).scopes).toEqual(["status"]);
  });
  it("a required consent narrows; a missing one empties", () => {
    const base = { declared: decl, who: "user" as const, ceiling: ["*"], via: { permissions: [{ resource: "app:t", access: ["*"] }], self: false } };
    expect(effectiveAppScopes("t", { ...base, consent: [{ resource: "app:t", access: ["read"] }] }).scopes).toEqual(["read"]);
    expect(effectiveAppScopes("t", { ...base, consent: null }).scopes).toEqual([]);
  });
  it("records why each declared scope was taken away, at the first step that took it", () => {
    const e = effectiveAppScopes("t", {
      declared: decl,
      who: "user",
      ceiling: ["app:t:read", "app:t:write"],
      via: { permissions: [{ resource: "app:t", access: ["read", "write"] }], self: false },
      consent: [{ resource: "app:t", access: ["read"] }],
    });
    expect(e.scopes).toEqual(["read"]);
    expect(e.denied).toEqual({ status: "ceiling", write: "consent" });
    expect(denialOf(e.denied)).toEqual({ reason: "consent", scopes: ["write"] });
    expect(denialOf({ a: "ceiling", b: "grant", c: "ceiling" })).toEqual({ reason: "grant", scopes: ["b"] });
    expect(denialOf({ a: "ceiling" })).toEqual({ reason: "ceiling", scopes: ["a"] });
    expect(denialOf({})).toBeUndefined();
    // Scopes declared for other kinds of principal were never on offer: not denied, but not offered.
    expect(effectiveAppScopes("t", { declared: decl, who: "anonymous", ceiling: [] })).toMatchObject({ denied: { status: "ceiling" }, notOffered: ["read", "write", "reindex"] });
  });
  it("no declared scopes, nothing effective", () => {
    expect(effectiveAppScopes("t", { declared: undefined, who: "user", ceiling: ["*"] }).scopes).toEqual([]);
  });
});

describe("effective host scopes", () => {
  const host = { "profile.read": {}, "orders.write": { principals: ["user" as const] } };
  it("intersects host declarations, ceiling and grant", () => {
    expect(effectiveHostScopes({ declared: host, who: "user", ceiling: ["host:*"], via: { permissions: [{ resource: "host:profile.read", access: ["call"] }], self: false } }).scopes).toEqual(["profile.read"]);
    expect(effectiveHostScopes({ declared: host, who: "app", via: { permissions: [{ resource: "host:*", access: ["call"] }], self: false } }).scopes).toEqual(["profile.read"]);
    expect(effectiveHostScopes({ declared: host, who: "user", ceiling: ["app:*:*"], via: { permissions: [{ resource: "*", access: ["*"] }], self: false } }).scopes).toEqual([]);
  });
});

describe("public paths and auth requests", () => {
  const manifest: RootstockManifest = {
    rootstock: 1,
    id: "com.a.app",
    version: "1.2.0",
    compatibilityDate: "2026-12-01",
    egress: ["https://api.x"],
    auth: { public: ["/hooks/", "/status"], requests: { app: ["app:com.b.app:read", "infra:kv:shared/x#rw"], delegate: ["host:p"], offline: true } },
  };
  const grant: AppGrant = {
    tenantId: "t",
    appId: "com.a.app",
    grantId: "g",
    revision: 1,
    app: [{ resource: "public:/hooks/", access: ["anonymous"] }, { resource: "app:com.b.app", access: ["read"] }, { resource: "net:https://api.x", access: ["fetch"] }],
    delegate: [],
    offline: false,
  };
  it("matches prefixes on segment boundaries", () => {
    expect(underPrefix("/hooks/pay", "/hooks/")).toBe(true);
    expect(underPrefix("/hooks", "/hooks/")).toBe(false);
    expect(underPrefix("/status", "/status")).toBe(true);
    expect(underPrefix("/status/x", "/status")).toBe(true);
    expect(underPrefix("/statusx", "/status")).toBe(false);
    expect(underPrefix("/x", "x")).toBe(false);
  });
  it("needs both the declaration and the grant", () => {
    expect(publicPrefixFor("/hooks/pay", manifest, grant)).toBe("/hooks/");
    expect(publicPrefixFor("/status", manifest, grant)).toBeUndefined();
    expect(publicPrefixFor("/hooks/pay", manifest, undefined)).toBeUndefined();
  });
  it("reports what the grant lacks", async () => {
    const r = await authRequests(manifest, grant);
    expect(r.requested.app).toEqual([{ resource: "app:com.b.app", access: ["read"] }, { resource: "infra:kv:shared/x", access: ["r", "w"] }]);
    expect(r.missing).toEqual({
      app: [{ resource: "infra:kv:shared/x", access: ["r", "w"] }],
      delegate: [{ resource: "host:p", access: ["call"] }],
      offline: true,
      egress: [],
      public: ["/status"],
    });
    expect(r.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    const reordered = await authRequests({ ...manifest, auth: { requests: manifest.auth!.requests!, public: manifest.auth!.public! } }, undefined);
    expect(reordered.manifestHash).toBe(r.manifestHash);
    expect(reordered.grant).toBeUndefined();
  });
});
