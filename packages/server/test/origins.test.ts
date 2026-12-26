import { beforeEach, describe, expect, it } from "vitest";
import { appOriginKey } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../src/env.js";
import { REFRESH_MS, appCookies, appForHost, appOriginResponse, resetAppOrigins } from "../src/gateway/origins.js";

const env = { ROOTSTOCK_APP_ORIGIN: "https://{key}.rsapps.example" } as PlatformEnv;

function lookup(tenants: Record<string, string[]>) {
  const calls = { tenants: 0, apps: 0 };
  return {
    calls,
    tenantIds: async () => (calls.tenants++, Object.keys(tenants)),
    appIds: async (t: string) => (calls.apps++, tenants[t] ?? []),
  };
}

describe("app origins in the gateway", () => {
  beforeEach(() => resetAppOrigins());

  it("finds the tenant and app of a key, and ignores other hosts", async () => {
    const l = lookup({ acme: ["com.acme.crm", "com.acme.notes"], beta: ["com.acme.crm"] });
    const host = (await appOriginKey("beta", "com.acme.crm")) + ".rsapps.example";
    expect(await appForHost(env, host, l, 0)).toEqual({ tenantId: "beta", appId: "com.acme.crm" });
    expect(await appForHost(env, host.toUpperCase(), l, 1)).toEqual({ tenantId: "beta", appId: "com.acme.crm" });
    expect(await appForHost(env, "rs.example", l, 2)).toBeUndefined();
    expect(await appForHost({} as PlatformEnv, host, l, 3)).toBeUndefined();
    await expect(appForHost(env, "www.rsapps.example", l, 4)).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    expect(l.calls).toEqual({ tenants: 1, apps: 1 });
  });

  it("reloads after a miss, at most once per refresh interval", async () => {
    const tenants: Record<string, string[]> = { acme: ["com.acme.crm"] };
    const l = lookup(tenants);
    await appForHost(env, (await appOriginKey("acme", "com.acme.crm")) + ".rsapps.example", l, 0);
    const later = (await appOriginKey("acme", "com.acme.later")) + ".rsapps.example";
    tenants.acme!.push("com.acme.later");
    // Within the interval a miss does not reload.
    await expect(appForHost(env, later, l, REFRESH_MS - 1)).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    expect(l.calls.apps).toBe(1);
    expect(await appForHost(env, later, l, REFRESH_MS + 1)).toEqual({ tenantId: "acme", appId: "com.acme.later" });
    expect(l.calls.apps).toBe(2);
    await expect(appForHost(env, (await appOriginKey("nobody", "x.y")) + ".rsapps.example", l, REFRESH_MS + 2)).rejects.toMatchObject({ code: "E_NOT_FOUND" });
  });

  it("refuses a bad template on every request", async () => {
    await expect(appForHost({ ROOTSTOCK_APP_ORIGIN: "https://apps.example" } as PlatformEnv, "x", lookup({}), 0)).rejects.toMatchObject({ code: "E_INTERNAL" });
  });

  it("lets only __Host- cookies through, both ways", async () => {
    expect(appCookies("a=1; __Host-s=2;  __Host-t=3 ; __Secure-u=4")).toBe("__Host-s=2; __Host-t=3");
    expect(appCookies("a=1")).toBeUndefined();
    expect(appCookies(null)).toBeUndefined();
    const res = new Response("x", { headers: { "content-security-policy": "default-src 'self'" } });
    res.headers.append("set-cookie", "__Host-s=1; Secure; Path=/");
    res.headers.append("set-cookie", "wide=1; Domain=rsapps.example");
    res.headers.append("set-cookie", "__Secure-x=1; Secure; Domain=rsapps.example");
    const out = appOriginResponse(res);
    expect(out.headers.getSetCookie()).toEqual(["__Host-s=1; Secure; Path=/"]);
    expect(out.headers.get("content-security-policy")).toBe("default-src 'self'");
    expect(out.headers.get("x-content-type-options")).toBe("nosniff");
  });
});
