import { describe, expect, it } from "vitest";
import { auditRoute } from "../src/audit.js";

describe("audit routes", () => {
  it("names each admin change", () => {
    const cases: [string, string, unknown][] = [
      ["PUT", "/v1/apps/com.acme.a/packages/" + "a".repeat(64), { action: "package.upload", appId: "com.acme.a", target: "a".repeat(64) }],
      ["POST", "/v1/apps/com.acme.a/deployments", { action: "deployment.create", appId: "com.acme.a" }],
      ["POST", "/v1/apps/com.acme.a/rollback", { action: "deployment.rollback", appId: "com.acme.a" }],
      ["POST", "/v1/apps/com.acme.a--draft-1/promote", { action: "deployment.promote", appId: "com.acme.a--draft-1" }],
      ["DELETE", "/v1/apps/com.acme.a", { action: "app.uninstall", appId: "com.acme.a" }],
      ["PUT", "/v1/apps/com.acme.a/grant", { action: "grant.put", appId: "com.acme.a" }],
      ["DELETE", "/v1/apps/com.acme.a/grant", { action: "grant.delete", appId: "com.acme.a" }],
      ["PUT", "/v1/apps/com.acme.a/resources", { action: "resources.put", appId: "com.acme.a" }],
      ["PUT", "/v1/apps/com.acme.a/secrets/API_KEY", { action: "secret.put", appId: "com.acme.a", target: "API_KEY" }],
      ["DELETE", "/v1/apps/com.acme.a/secrets/API_KEY", { action: "secret.delete", appId: "com.acme.a", target: "API_KEY" }],
      ["POST", "/v1/apps/com.acme.a/queues/JOBS/dead-letter/replay", { action: "queue.replay", appId: "com.acme.a", target: "JOBS" }],
      ["DELETE", "/v1/apps/com.acme.a/queues/JOBS/dead-letter", { action: "queue.purge", appId: "com.acme.a", target: "JOBS" }],
      ["GET", "/v1/apps/com.acme.a/export", { action: "data.export", appId: "com.acme.a" }],
      ["DELETE", "/v1/apps/com.acme.a/data", { action: "data.purge", appId: "com.acme.a" }],
      ["POST", "/v1/apps/com.acme.a/import", { action: "data.import", appId: "com.acme.a" }],
      ["POST", "/v1/apps/com.acme.a/import/finish", { action: "data.import.finish", appId: "com.acme.a" }],
      ["POST", "/v1/apps/com.acme.a/restore", { action: "deployment.restore", appId: "com.acme.a" }],
      ["DELETE", "/v1/apps/com.acme.a/suspension", { action: "app.resume", appId: "com.acme.a" }],
      ["POST", "/v1/apps/com.acme.a/canary", { action: "canary.end", appId: "com.acme.a" }],
      ["PUT", "/v1/users/u%201/consents/com.acme.a", { action: "consent.put", appId: "com.acme.a", target: "u 1" }],
      ["DELETE", "/v1/users/u1/consents/com.acme.a", { action: "consent.delete", appId: "com.acme.a", target: "u1" }],
      ["POST", "/v1/users/u1/revoke", { action: "user.revoke", target: "u1" }],
      ["PUT", "/v1/shared/kv/acme.crm%2Fcontacts", { action: "shared.put", target: "kv/acme.crm/contacts" }],
      ["DELETE", "/v1/shared/blob/acme.crm%2Ffiles", { action: "shared.delete", target: "blob/acme.crm/files" }],
      ["POST", "/v1/users/u1/purge", { action: "user.purge", target: "u1" }],
      ["POST", "/v1/users/u1/ceiling-changed", { action: "user.ceiling-changed", target: "u1" }],
      ["PUT", "/v1/host-scopes", { action: "host-scopes.put" }],
      ["PUT", "/v1/host-api", { action: "host-api.put" }],
      ["DELETE", "/v1/host-api", { action: "host-api.delete" }],
      ["PUT", "/v1/policy", { action: "policy.put" }],
      ["PUT", "/v1/ceilings/sales", { action: "ceiling.put", target: "sales" }],
      ["DELETE", "/v1/ceilings/sales", { action: "ceiling.delete", target: "sales" }],
      ["POST", "/v1/deployment-groups", { action: "deployment-group.create" }],
      ["POST", "/v1/deployment-groups/g1/rollback", { action: "deployment-group.rollback", target: "g1" }],
      ["PUT", "/v1/tenants/acme", { action: "tenant.put" }],
      ["DELETE", "/v1/tenants/acme", { action: "tenant.delete" }],
      ["POST", "/v1/tenants/acme/apps/com.acme.a/strikes", { action: "app.strike", appId: "com.acme.a" }],
      ["PUT", "/v1/apps/com.acme.a/rate-limits", { action: "rate-limits.put", appId: "com.acme.a" }],
      ["DELETE", "/v1/apps/com.acme.a/rate-limits", { action: "rate-limits.delete", appId: "com.acme.a" }],
      ["PUT", "/v1/tenants/acme/apps/com.acme.a/rate-limit-ceiling", { action: "rate-limits.ceiling.put", appId: "com.acme.a" }],
      ["DELETE", "/v1/tenants/acme/apps/com.acme.a/rate-limit-ceiling", { action: "rate-limits.ceiling.delete", appId: "com.acme.a" }],
    ];
    for (const [method, path, expected] of cases) {
      const r = auditRoute(method, path);
      expect(r && { action: r.action, ...(r.appId ? { appId: r.appId } : {}), ...(r.target ? { target: r.target } : {}) }, method + " " + path).toEqual(expected);
    }
  });

  it("records unknown changes generically, and no reads or tokens", () => {
    expect(auditRoute("POST", "/v1/apps/com.acme.a/something")).toEqual({ action: "admin.post", appId: "com.acme.a", target: "/v1/apps/com.acme.a/something" });
    expect(auditRoute("DELETE", "/v1/other")).toEqual({ action: "admin.delete", target: "/v1/other" });
    for (const [method, path] of [
      ["GET", "/v1/apps/com.acme.a/deployments"],
      ["GET", "/v1/apps/com.acme.a/secrets"],
      ["GET", "/v1/audit"],
      ["POST", "/v1/token"],
      ["GET", "/.well-known/jwks.json"],
      ["GET", "/v1/apps/com.acme.a/logs"],
      ["POST", "/v1/apps/com.acme.a/import/sql/DB"],
      ["PUT", "/v1/apps/com.acme.a/import/blob/FILES"],
    ]) {
      expect(auditRoute(method!, path!), method + " " + path).toBeUndefined();
    }
  });

  it("keeps the facts of the answer", () => {
    const r = auditRoute("POST", "/v1/apps/com.acme.a/deployments")!;
    expect(r.detail!({ id: "d1", version: "1.0.0", digest: "x", status: "active" })).toEqual({ deployment: "d1", version: "1.0.0", digest: "x" });
    expect(auditRoute("PUT", "/v1/apps/com.acme.a/secrets/K")!.detail!({ name: "K", set: true, fingerprint: "ab12" })).toEqual({ fingerprint: "ab12" });
  });
});
