import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

// npm run build writes it; an app without a build step ships this one file.
const file = new URL("../dist/app.bundle.js", import.meta.url);

describe("app.bundle.js", () => {
  it("is one self-contained module with the app side's exports", async () => {
    const text = await readFile(file, "utf8");
    expect(text).not.toMatch(/^\s*import\b|\bimport\s*\(|\bfrom\s*["']/m);
    const mod = (await import(file.href)) as typeof import("../src/app.js");
    expect(Object.keys(mod).sort()).toEqual(["FETCH_METHOD", "TOKEN_METHOD", "backend"]);
    const calls: unknown[][] = [];
    const app = { with: () => ({ call: async (...a: unknown[]) => (calls.push(a), { status: 200, statusText: "OK", headers: [["content-type", "text/plain"]], body: new Response("hi").body }) }) };
    const res = await mod.backend(app).fetch("/x?y=1", { method: "POST", body: "b" });
    expect(await res.text()).toBe("hi");
    expect(calls[0]).toEqual(["host", "rootstock.fetch", { method: "POST", path: "/x?y=1", headers: [], body: "b" }]);
  });
});
