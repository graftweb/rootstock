import { describe, expect, it } from "vitest";
import { add, countedBody, countEntries, isEmpty, parseStep, zero } from "../src/observe/meter.js";
import { checkWebhookUrl, parseRules, sign } from "../src/observe/webhook.js";

const code = (fn: () => unknown) => {
  try {
    fn();
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe("meter", () => {
  it("counts requests by status class and events by outcome", () => {
    const base = { occurredAt: 0, deployment: "d", requestId: "r" };
    const c = countEntries([
      { ...base, type: "request", method: "GET", path: "/", status: 200, wallMs: 5 },
      { ...base, type: "request", method: "GET", path: "/", status: 404, wallMs: 1 },
      { ...base, type: "request", method: "GET", path: "/", status: 503, wallMs: 30, code: "E_LIMIT_EXCEEDED" },
      { ...base, type: "event", event: "scheduled", status: 204, wallMs: 7 },
      { ...base, type: "event", event: "queue", status: 0, wallMs: 2, error: "timeout" },
      { ...base, type: "console", level: "log", message: "x" },
    ]);
    expect(c).toEqual({ requests: 3, wallMs: 36, clientErrors: 1, errors: 1, events: 2, eventWallMs: 9, eventErrors: 1 });
    expect(add(c, { sqlCalls: 2, requests: 1 })).toMatchObject({ requests: 4, sqlCalls: 2 });
    expect(isEmpty({})).toBe(true);
    expect(isEmpty({ kvCalls: 0 })).toBe(true);
    expect(Object.values(zero()).every((v) => v === 0)).toBe(true);
  });

  it("parses steps that are multiples of five minutes", () => {
    expect(parseStep("5m")).toBe(300_000);
    expect(parseStep("1h")).toBe(3_600_000);
    expect(parseStep("7d")).toBe(7 * 86_400_000);
    for (const bad of ["7m", "0m", "1s", "h", "1.5h", ""]) expect(code(() => parseStep(bad))).toBe("E_REQUEST_INVALID");
  });

  it("counts the bytes of a body as it is read", async () => {
    let total = -1;
    const body = countedBody(new Response("hello, world").body!, (n) => (total = n));
    expect(await new Response(body).text()).toBe("hello, world");
    expect(total).toBe(12);
  });
});

describe("usage alert settings", () => {
  it("takes https to public hosts, and http only to the local machine", () => {
    expect(checkWebhookUrl("https://hooks.example.com/rootstock")).toBe("https://hooks.example.com/rootstock");
    expect(checkWebhookUrl("http://127.0.0.1:9000/x")).toBe("http://127.0.0.1:9000/x");
    expect(checkWebhookUrl("http://localhost/x")).toBe("http://localhost/x");
    for (const bad of ["http://example.com/", "https://10.0.0.1/", "https://localhost./", "ftp://example.com/", "not a url", 7]) expect(code(() => checkWebhookUrl(bad))).toBe("E_REQUEST_INVALID");
  });

  it("checks rules", () => {
    expect(parseRules([{ id: "a", metric: "requests", window: "1h", threshold: 10 }, { id: "b", appId: "com.acme.x", metric: "egressBytes", window: "1d", threshold: 1e9 }])).toHaveLength(2);
    for (const bad of [
      [{ id: "a", metric: "nope", window: "1h", threshold: 1 }],
      [{ id: "a", metric: "requests", window: "1w", threshold: 1 }],
      [{ id: "a", metric: "requests", window: "1h", threshold: 0 }],
      [{ id: "a b", metric: "requests", window: "1h", threshold: 1 }],
      [{ id: "a", metric: "requests", window: "1h", threshold: 1 }, { id: "a", metric: "errors", window: "1h", threshold: 1 }],
      "rules",
    ]) {
      expect(code(() => parseRules(bad))).toBe("E_REQUEST_INVALID");
    }
  });

  it("signs with HMAC-SHA256 in hex", async () => {
    expect(await sign("key", "The quick brown fox jumps over the lazy dog")).toBe("f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  });
});
