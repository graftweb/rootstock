import { describe, expect, it } from "vitest";
import { withLegacyEntry, withOccurredAt } from "../src/legacy.js";

describe("records written before 0.2.0", () => {
  it("reads at as occurredAt, and a request's via as callerApp", () => {
    expect(withOccurredAt({ at: 5, action: "x" } as never)).toEqual({ occurredAt: 5, action: "x" });
    expect(withOccurredAt({ occurredAt: 6, action: "x" })).toEqual({ occurredAt: 6, action: "x" });
    expect(withLegacyEntry({ type: "request", at: 7, via: "com.a.b", path: "/" } as never)).toEqual({ type: "request", occurredAt: 7, callerApp: "com.a.b", path: "/" });
    expect(withLegacyEntry({ type: "console", at: 8, message: "m" } as never)).toEqual({ type: "console", occurredAt: 8, message: "m" });
  });
});
