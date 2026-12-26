import { describe, expect, it } from "vitest";
import { currentCode, withLegacyCanary, withLegacyEntry, withLegacyEvent, withOccurredAt, withSuspendedAt } from "../src/legacy.js";

describe("records written before 0.2.0", () => {
  it("reads at as occurredAt, and a request's via as callerApp", () => {
    expect(withOccurredAt({ at: 5, action: "x" } as never)).toEqual({ occurredAt: 5, action: "x" });
    expect(withOccurredAt({ occurredAt: 6, action: "x" })).toEqual({ occurredAt: 6, action: "x" });
    expect(withLegacyEntry({ type: "request", at: 7, via: "com.a.b", path: "/" } as never)).toEqual({ type: "request", occurredAt: 7, callerApp: "com.a.b", path: "/" });
    expect(withLegacyEntry({ type: "console", at: 8, message: "m" } as never)).toEqual({ type: "console", occurredAt: 8, message: "m" });
  });

  it("reads renamed error codes with their new names", () => {
    expect(currentCode("E_INVALID_REQUEST")).toBe("E_REQUEST_INVALID");
    expect(currentCode("E_QUOTA")).toBe("E_QUOTA_EXCEEDED");
    expect(currentCode("E_NOT_FOUND")).toBe("E_NOT_FOUND");
    expect(currentCode(undefined)).toBeUndefined();
    expect(withLegacyEntry({ type: "request", at: 1, status: 507, code: "E_QUOTA" } as never)).toEqual({ type: "request", occurredAt: 1, status: 507, code: "E_QUOTA_EXCEEDED" });
  });

  it("reads a suspension's since as suspendedAt, also inside log entries and webhook events", () => {
    expect(withSuspendedAt({ since: 3, reason: "r" } as never)).toEqual({ suspendedAt: 3, reason: "r" });
    expect(withSuspendedAt({ suspendedAt: 4, reason: "r" } as never)).toEqual({ suspendedAt: 4, reason: "r" });
    expect(withLegacyEntry({ type: "alert", at: 2, suspension: { since: 3, reason: "r" } } as never)).toEqual({ type: "alert", occurredAt: 2, suspension: { suspendedAt: 3, reason: "r" } });
    expect(withLegacyEvent({ type: "app.suspended", at: 2, appId: "com.a.b", suspension: { since: 3, reason: "r" } } as never)).toEqual({
      type: "app.suspended",
      occurredAt: 2,
      appId: "com.a.b",
      suspension: { suspendedAt: 3, reason: "r" },
    });
    expect(withLegacyEvent({ type: "usage.threshold", at: 2, windowStart: 0, windowEnd: 1 } as never)).toEqual({ type: "usage.threshold", occurredAt: 2, windowStart: 0, windowEnd: 1 });
  });

  it("reads a canary's minutes and deadline as durationMinutes and deadlineAt", () => {
    expect(withLegacyCanary({ percent: 5, minutes: 30, deadline: 99, served: 0, failed: 0 } as never)).toEqual({ percent: 5, durationMinutes: 30, deadlineAt: 99, served: 0, failed: 0 });
    expect(withLegacyCanary({ percent: 5, durationMinutes: 30, deadlineAt: 99 } as never)).toEqual({ percent: 5, durationMinutes: 30, deadlineAt: 99 });
  });
});
