import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ERRORS } from "../src/errors.js";

describe("docs/guide/errors.md", () => {
  const doc = readFileSync(new URL("../../../docs/guide/errors.md", import.meta.url), "utf8");
  const rows = [...doc.matchAll(/^\| `(E_[A-Z_]+)` \| (\d{3}) \|/gm)].map((m) => [m[1]!, Number(m[2])] as const);

  it("documents every code once, with its status", () => {
    expect(rows.map(([c]) => c).sort()).toEqual(Object.keys(ERRORS).sort());
    for (const [code, status] of rows) expect(status, code).toBe(ERRORS[code as keyof typeof ERRORS].status);
  });
});
