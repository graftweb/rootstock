import { describe, expect, it } from "vitest";
import type { Principal } from "@graftweb/rootstock-protocol";
import { defineWorker, router } from "../src/index.js";

const user: Principal = { tenantId: "acme", kind: "client", userId: "u1", scopes: ["notes.read"], requestId: "r1" };
const env = {} as never;
const ctx = (principal: Principal = user) => ({ principal, waitUntil() {} });
const body = async (res: Response) => (await res.json()) as { error?: { code: string; detail?: Record<string, unknown> } } & Record<string, unknown>;

const app = router()
  .get("/", () => new Response("root"))
  .get("/notes", "notes.read", () => Response.json({ list: true }))
  .post("/notes", { scope: ["notes.write"] }, () => new Response(null, { status: 201 }))
  .get("/notes/:id", { user: true }, (_r, _e, c) => Response.json(c.params))
  .delete("/notes/:id", "notes.write", () => new Response(null, { status: 204 }))
  .get("/files/*", (_r, _e, c) => Response.json(c.params));

describe("router", () => {
  it("matches methods, patterns and parameters", async () => {
    expect(await (await app.fetch(new Request("https://x/"), env, ctx())).text()).toBe("root");
    expect(await body(await app.fetch(new Request("https://x/notes"), env, ctx()))).toEqual({ list: true });
    expect(await body(await app.fetch(new Request("https://x/notes/a%20b"), env, ctx()))).toEqual({ id: "a b" });
    expect(await body(await app.fetch(new Request("https://x/files/a/b.txt"), env, ctx()))).toEqual({ "*": "a/b.txt" });
    expect(await body(await app.fetch(new Request("https://x/files/"), env, ctx()))).toEqual({ "*": "" });
    expect((await app.fetch(new Request("https://x/notes", { method: "HEAD" }), env, ctx())).status).toBe(200);
  });

  it("checks scopes and users before the handler", async () => {
    const write = await app.fetch(new Request("https://x/notes", { method: "POST" }), env, ctx());
    expect(write.status).toBe(403);
    expect((await body(write)).error).toMatchObject({ code: "E_FORBIDDEN", detail: { missing: ["notes.write"] } });
    expect((await app.fetch(new Request("https://x/notes", { method: "POST" }), env, ctx({ ...user, scopes: ["*"] }))).status).toBe(201);
    const anonymous = await app.fetch(new Request("https://x/notes/1"), env, ctx({ tenantId: "acme", kind: "anonymous", scopes: [], requestId: "r2" }));
    expect((await body(anonymous)).error?.code).toBe("E_UNAUTHENTICATED");
  });

  it("answers unknown paths with 404 and other methods with 405 and Allow", async () => {
    const missing = await app.fetch(new Request("https://x/nope"), env, ctx());
    expect(missing.status).toBe(404);
    expect((await body(missing)).error?.code).toBe("E_NOT_FOUND");
    expect((await app.fetch(new Request("https://x/notes/"), env, ctx())).status).toBe(404);
    const put = await app.fetch(new Request("https://x/notes/1", { method: "PUT" }), env, ctx());
    expect(put.status).toBe(405);
    expect(put.headers.get("allow")).toBe("DELETE, GET, HEAD");
    expect((await app.fetch(new Request("https://x/notes/%E0"), env, ctx())).status).toBe(400);
  });

  it("works as defineWorker's fetch", async () => {
    const worker = defineWorker({ fetch: app.fetch });
    expect((await worker.fetch(new Request("https://x/notes"), env, ctx())).status).toBe(200);
  });

  it("refuses malformed patterns", () => {
    expect(() => router().get("notes", () => new Response())).toThrow(/starts with/);
    expect(() => router().get("/a/*/b", () => new Response())).toThrow(/may only end/);
  });
});
