import { describe, expect, it } from "vitest";
import { METRICS, type MetricValues } from "@graftweb/rootstock-protocol";
import { duration, formatMetrics } from "../src/metrics.js";

const values = (v: Partial<MetricValues>): MetricValues => ({ ...(Object.fromEntries(METRICS.map((m) => [m, 0])) as MetricValues), ...v });

describe("rootstock metrics", () => {
  it("prints one row per step and the totals", () => {
    const at = Date.UTC(2026, 11, 26, 10);
    const text = formatMetrics({
      appId: "a.b",
      from: at,
      to: at + 7_200_000,
      stepMs: 3_600_000,
      points: [{ at, ...values({ requests: 4, wallMs: 10, errors: 1, sqlCalls: 8 }) }, { at: at + 3_600_000, ...values({ egressRequests: 2, egressBytes: 3 * 1024 * 1024 }) }],
      totals: values({ requests: 4, wallMs: 10, errors: 1, sqlCalls: 8, egressRequests: 2, egressBytes: 3 * 1024 * 1024 }),
    });
    const lines = text.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^time\s+requests\s+4xx\s+5xx\s+avg ms/);
    expect(lines[1]).toMatch(/^2026-12-26T10:00Z\s+4\s+0\s+1\s+2\.5\s+0\s+8/);
    expect(lines[2]).toMatch(/3\.0 MiB$/);
    expect(lines[3]).toMatch(/^total/);
  });

  it("reads durations", () => {
    expect(duration("30m", "--since")).toBe(1_800_000);
    expect(duration("7d", "--since")).toBe(7 * 86_400_000);
    expect(() => duration("1w", "--since")).toThrow(/duration/);
  });
});
