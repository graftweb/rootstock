import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlatformEnv } from "../src/env.js";
import { outboundFetch, serviceOrigins } from "../src/outbound.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the platform's outbound requests", () => {
  it("go to the service binding of their origin, and to fetch() otherwise", async () => {
    const seen: Request[] = [];
    const env = {
      ROOTSTOCK_SERVICE_ORIGINS: JSON.stringify({ "https://erp.example.com": "HOST_ERP" }),
      HOST_ERP: { fetch: async (r: Request) => (seen.push(r), new Response("from the binding")) },
    } as unknown as PlatformEnv;
    const global = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("from fetch"));
    const out = outboundFetch(env);
    const res = await out("https://erp.example.com/api/apps/x?y=1", { method: "POST", body: "hi", headers: { authorization: "Bearer t" }, redirect: "manual" });
    expect(await res.text()).toBe("from the binding");
    expect(seen[0]!.url).toBe("https://erp.example.com/api/apps/x?y=1");
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer t");
    expect(seen[0]!.redirect).toBe("manual");
    expect(await seen[0]!.text()).toBe("hi");
    expect(await (await out("https://other.example.com/")).text()).toBe("from fetch");
    expect(await (await out("https://erp.example.com:8443/")).text()).toBe("from fetch");
    expect(global).toHaveBeenCalledTimes(2);
  });

  it("use fetch() without a configuration, and refuse a broken one", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("from fetch"));
    expect(await (await outboundFetch({} as PlatformEnv)("https://erp.example.com/")).text()).toBe("from fetch");
    for (const raw of ["{", "[]", JSON.stringify({ "https://erp.example.com/path": "X" }), JSON.stringify({ "not a url": "X" }), JSON.stringify({ "https://erp.example.com": 1 })]) {
      expect(() => serviceOrigins(raw)).toThrow(/ROOTSTOCK_SERVICE_ORIGINS/);
    }
    const missing = outboundFetch({ ROOTSTOCK_SERVICE_ORIGINS: JSON.stringify({ "https://erp.example.com": "NOPE" }) } as unknown as PlatformEnv);
    expect(() => missing("https://erp.example.com/")).toThrow(/not a service binding/);
  });
});
