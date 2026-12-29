import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { generateHostTypes, readHostApi, writeTypes } from "../src/index.js";
import { schemaType } from "../src/host-types.js";

const document = {
  openapi: "3.1.0",
  info: { title: "Acme ERP", version: "2" },
  paths: {
    "/profile": {
      get: { summary: "The user's profile", responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Profile" } } } } } },
    },
    "/orders/{id}": {
      parameters: [{ name: "id", in: "path", required: true }],
      get: { responses: { "200": { $ref: "#/components/responses/Order" } } },
      put: {
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/OrderInput" } } } },
        responses: { "200": { $ref: "#/components/responses/Order" } },
      },
      delete: { responses: { "204": { description: "Deleted" } } },
    },
  },
  components: {
    schemas: {
      Profile: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string", description: "Display name" }, manager: { type: ["string", "null"] } } },
      Order: { type: "object", required: ["id", "status"], properties: { id: { type: "string" }, status: { enum: ["open", "closed"] }, lines: { type: "array", items: { type: "object", properties: { qty: { type: "integer" } } } } } },
      OrderInput: { allOf: [{ $ref: "#/components/schemas/Order" }, { type: "object", properties: { note: { type: "string", nullable: true } } }] },
    },
    responses: { Order: { content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } } },
  },
};

/** Type-check files with the generated declarations; resolves to the diagnostics. */
async function typecheck(files: Record<string, string>): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), "rootstock-host-types-"));
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  const program = ts.createProgram(
    Object.keys(files).map((f) => join(dir, f)),
    { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ["lib.es2022.d.ts", "lib.dom.d.ts"], types: [] },
  );
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

describe("host types", () => {
  it("types the JSON schemas", () => {
    expect(schemaType({ type: "object", required: ["a"], properties: { a: { type: "integer" }, "b-c": { type: "boolean" } } })).toBe('{\n  a: number;\n  "b-c"?: boolean;\n}');
    expect(schemaType({ type: ["string", "null"] })).toBe("string | null");
    expect(schemaType({ type: "string", nullable: true })).toBe("string | null");
    expect(schemaType({ oneOf: [{ const: 1 }, { enum: ["a", null] }] })).toBe('1 | ("a" | null)');
    expect(schemaType({ type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } })).toBe("(string | number)[]");
    expect(schemaType({ type: "object", additionalProperties: { type: "number" } })).toBe("Record<string, number>");
    expect(schemaType({ $ref: "#/components/schemas/A~1B" })).toBe('HostSchemas["A/B"]');
    expect(schemaType({ $ref: "https://example.com/schema.json" })).toBe("unknown");
    expect(schemaType({ format: "binary" })).toBe("unknown");
  });

  it("types env.RS.host() from the host's OpenAPI document", async () => {
    const text = generateHostTypes({ format: "openapi", document })!;
    expect(text).toContain("(Acme ERP 2)");
    expect(text).toContain('"GET /orders/{id}": {');
    expect(text).toContain("fetch(input: HostPath<@@/orders/§{string}@@>".replaceAll("@@", "@").replaceAll("@", String.fromCharCode(96)).replaceAll("§", "$"));
    const usage = [
      'import type { HostClient, HostSchemas } from "./rootstock-host";',
      "declare const host: HostClient;",
      "export async function run(): Promise<void> {",
      '  const me: HostSchemas["Profile"] = await (await host.fetch("/profile")).json();',
      '  const name: string = (await (await host.fetch("https://host/profile?fields=name")).json()).name;',
      '  const status: "open" | "closed" = (await (await host.fetch("/orders/7")).json()).status;',
      '  const put = await host.fetch("/orders/7", { method: "PUT", body: JSON.stringify({ id: "7", status: "open" }) });',
      "  const qty: number | undefined = (await put.json()).lines?.[0]?.qty;",
      '  const gone: undefined = await (await host.fetch("/orders/7", { method: "DELETE" })).json();',
      '  const other: Response = await host.fetch("/not-described", { method: "POST" });',
      "  // @ts-expect-error: a profile has no email",
      '  (await (await host.fetch("/profile")).json()).email;',
      "  // @ts-expect-error: an order's status is open or closed",
      '  const wrong: "draft" = (await (await host.fetch("/orders/7")).json()).status;',
      "  void [me, name, status, qty, gone, other, wrong];",
      "}",
      "",
    ].join("\n");
    expect(await typecheck({ "rootstock-host.d.ts": text, "usage.ts": usage })).toEqual([]);
  });

  it("has no types for a Markdown description", () => {
    expect(generateHostTypes({ format: "markdown", text: "# Host" })).toBeUndefined();
  });

  it("writes rootstock-host.d.ts next to the env, from a file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rootstock-host-api-"));
    await writeFile(join(dir, "rootstock.json"), JSON.stringify({ rootstock: 1, id: "com.example.notes", version: "0.1.0", compatibilityDate: "2026-12-01" }));
    await writeFile(join(dir, "openapi.json"), JSON.stringify(document));
    const hostApi = await readHostApi(join(dir, "openapi.json"));
    expect(hostApi).toEqual({ format: "openapi", document });
    const r = await writeTypes({ dir, hostApi });
    expect(r.host).toEqual({ out: join(dir, "rootstock-host.d.ts"), changed: true });
    expect((await writeTypes({ dir, hostApi })).host!.changed).toBe(false);
    expect((await writeTypes({ dir })).host).toBeUndefined();
    await expect(writeTypes({ dir, hostApi: { format: "markdown", text: "# Host" } })).rejects.toThrow(/Markdown/);
    await writeFile(join(dir, "bad.json"), JSON.stringify({ paths: {} }));
    await expect(readHostApi(join(dir, "bad.json"))).rejects.toThrow(/not an OpenAPI document/);
  });
});
