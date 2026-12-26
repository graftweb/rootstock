import { describe, expect, it } from "vitest";
import { AuthState } from "../../src/auth/store.js";
import { sqlite } from "./helpers.js";

describe("auth state written before 0.2.0", () => {
  it("reads grants with appPermissions and delegable, and the policy's accessTokenTtl, with the current names", () => {
    const sql = sqlite();
    const state = new AuthState(sql);
    const permission = { resource: "infra:kv:acme.crm/contacts", access: ["r", "w"] };
    const old = { tenantId: "acme", appId: "com.acme.crm", grantId: "g1", revision: 3, appPermissions: [permission], delegable: [], offline: false };
    sql.exec("INSERT INTO grants (app_id, v) VALUES (?, ?)", old.appId, JSON.stringify(old)).toArray();
    sql.exec("INSERT INTO kv (k, v) VALUES ('policy', ?)", JSON.stringify({ accessTokenTtl: 120, allowDirectClients: false })).toArray();

    expect(state.getGrant("com.acme.crm")).toEqual({ tenantId: "acme", appId: "com.acme.crm", grantId: "g1", revision: 3, app: [permission], delegate: [], offline: false });
    expect(state.infraGrants()).toEqual([{ appId: "com.acme.crm", ...permission }]);
    expect(state.getPolicy()).toMatchObject({ accessTokenTtlSeconds: 120, allowDirectClients: false });
    expect(state.getPolicy()).not.toHaveProperty("accessTokenTtl");
    expect(state.putPolicy({ allowDirectClients: true })).toMatchObject({ accessTokenTtlSeconds: 120, allowDirectClients: true });
  });
});
