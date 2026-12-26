import { describe, expect, it } from "vitest";
import { InflightTracker } from "../src/inflight.js";

const line = (o: Record<string, unknown>) => JSON.stringify({ source: "rootstock-inflight", ...o });
const start = (id: string, appId: string, kind = "request") => line({ phase: "start", id, tenantId: "t1", appId, deployment: "d1", requestId: "r-" + id, kind });

describe("in-flight tracker", () => {
  it("keeps the platform's lines and passes the others on", () => {
    const t = new InflightTracker();
    expect(t.line("Listening on http://127.0.0.1:8787")).toBe(false);
    expect(t.line('{"source":"rootstock-access","status":200}')).toBe(false);
    expect(t.line(start("a", "com.test.one"), 1)).toBe(true);
    expect(t.line('{"source":"rootstock-inflight", broken')).toBe(false);
    expect(t.inflight()).toEqual([{ id: "a", tenantId: "t1", appId: "com.test.one", deployment: "d1", requestId: "r-a", kind: "request", startedAt: 1 }]);
  });

  it("blames the most recent invocation that did not end", () => {
    const t = new InflightTracker();
    expect(t.suspect()).toBeUndefined();
    t.line(start("a", "com.test.slow"));
    t.line(start("b", "com.test.spin"));
    t.line(start("c", "com.test.quick", "queue"));
    t.line(line({ phase: "end", id: "c" }));
    expect(t.suspect()).toMatchObject({ id: "b", appId: "com.test.spin" });
    expect(t.inflight().map((i) => i.id)).toEqual(["a", "b"]);
    t.line(line({ phase: "end", id: "b" }));
    t.line(line({ phase: "end", id: "a" }));
    expect(t.suspect()).toBeUndefined();
  });

  it("forgets the oldest invocations past its bound", () => {
    const t = new InflightTracker(2);
    for (const id of ["a", "b", "c"]) t.line(start(id, "com.test.app"));
    expect(t.inflight().map((i) => i.id)).toEqual(["b", "c"]);
  });
});
