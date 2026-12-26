import { describe, expect, it } from "vitest";
import { verifyWebhook } from "../src/index.js";

async function signed(secret: string, body: string, t: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(t + "." + body)));
  return "t=" + t + ",v1=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("verifyWebhook", () => {
  const body = JSON.stringify({ id: "e1", type: "usage.threshold", tenantId: "acme", appId: "a.b", value: 9 });
  const now = 1_800_000_000_000;
  const t = now / 1000;

  it("accepts a fresh call signed with the secret", async () => {
    const request = new Request("https://host.example/hook", { method: "POST", body, headers: { "rootstock-signature": await signed("whsec_1", body, t) } });
    expect(await verifyWebhook("whsec_1", request, { now })).toMatchObject({ id: "e1", value: 9 });
  });

  it("refuses another secret, a changed body, an old call and a missing header", async () => {
    const signature = await signed("whsec_1", body, t);
    await expect(verifyWebhook("whsec_2", { body, signature }, { now })).rejects.toThrow(/does not match/);
    await expect(verifyWebhook("whsec_1", { body: body.replace("9", "8"), signature }, { now })).rejects.toThrow(/does not match/);
    await expect(verifyWebhook("whsec_1", { body, signature }, { now: now + 301_000 })).rejects.toThrow(/too old/);
    await expect(verifyWebhook("whsec_1", { body, signature: null }, { now })).rejects.toThrow(/no Rootstock-Signature/);
  });
});
