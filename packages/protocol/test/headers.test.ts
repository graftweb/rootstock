import { describe, expect, it } from "vitest";
import { decodePrincipal, encodePrincipal, type Principal } from "../src/index.js";

describe("principal header", () => {
  it("round-trips any characters", () => {
    const p: Principal = { tenantId: "acme", kind: "client", userId: "u1", scopes: ["a.read"], claims: { name: "张三 ✓" }, requestId: "r" };
    const v = encodePrincipal(p);
    expect(v).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodePrincipal(v)).toEqual(p);
  });

  it("rejects garbage", () => {
    expect(() => decodePrincipal(encodePrincipal({ x: 1 } as unknown as Principal))).toThrow();
  });
});
