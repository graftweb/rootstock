import { describe, expect, it } from "vitest";
import { appUrl, draftBase, isAppId, RootstockError } from "../src/index.js";

describe("names", () => {
  it("accepts app ids and drafts", () => {
    expect(isAppId("com.acme.crm")).toBe(true);
    expect(isAppId("com.acme.crm--draft-3")).toBe(true);
    expect(isAppId("com--acme")).toBe(false);
    expect(isAppId("Com.acme")).toBe(false);
    expect(draftBase("com.acme.crm--draft-3")).toBe("com.acme.crm");
    expect(draftBase("com.acme.crm")).toBeUndefined();
  });

  it("builds gateway urls", () => {
    expect(appUrl("https://rs.example.com/", "acme", "com.acme.crm", "orders")).toBe("https://rs.example.com/acme/com.acme.crm/orders");
  });

  it("renders errors", async () => {
    const res = new RootstockError("E_FORBIDDEN", "no").toResponse("r1");
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; requestId: string } };
    expect(body.error.code).toBe("E_FORBIDDEN");
    expect(body.error.requestId).toBe("r1");
  });
});
