import { describe, expect, it } from "vitest";
import { encodePrincipal, type Principal } from "@graftweb/rootstock-protocol";
import { defineWorker, hasScope, principalOf, requireScope, requireUser } from "../src/index.js";

const principal: Principal = { tenantId: "acme", kind: "client", userId: "u1", scopes: ["notes.read"], requestId: "r1" };
const env = {} as never;

describe("defineWorker", () => {
  it("passes ctx.principal and maps RootstockError to a response", async () => {
    const worker = defineWorker({
      fetch(_request, _env, ctx) {
        requireScope(ctx, "notes.write");
        return new Response("unreachable");
      },
    });
    const res = await worker.fetch(new Request("https://x/"), env, { waitUntil() {}, principal });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string; detail: { missing: string[] } } }).error).toMatchObject({ code: "E_FORBIDDEN", detail: { missing: ["notes.write"] } });
  });

  it("reads the principal header when ctx has none", async () => {
    const worker = defineWorker({ fetch: (_r, _e, ctx) => Response.json(ctx.principal) });
    const request = new Request("https://x/", { headers: { "rootstock-principal": encodePrincipal(principal) } });
    expect(await (await worker.fetch(request, env, { waitUntil() {} })).json()).toEqual(principal);
    expect(principalOf(request)).toEqual(principal);
  });

  it("only defines the handlers given", () => {
    expect(Object.keys(defineWorker({ fetch: () => new Response() }))).toEqual(["fetch"]);
    expect(Object.keys(defineWorker({ scheduled() {}, queue() {} })).sort()).toEqual(["fetch", "queue", "scheduled"]);
  });

  it("checks scopes and users", () => {
    expect(hasScope({ ...principal, scopes: ["*"] }, "anything")).toBe(true);
    expect(() => requireScope(principal, "notes.read")).not.toThrow();
    expect(requireUser(principal)).toBe("u1");
    expect(() => requireUser({ ...principal, userId: undefined })).toThrow(/signed-in/);
  });
});
