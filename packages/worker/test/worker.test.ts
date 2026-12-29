import { describe, expect, it } from "vitest";
import { encodePrincipal, type Principal } from "@graftweb/rootstock-protocol";
import { defineWorker, hasScope, principalOf, requireScope, requireUser, RootstockError } from "../src/index.js";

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
    expect(Object.keys(defineWorker({ scheduled() {}, queue() {}, health() {} })).sort()).toEqual(["fetch", "health", "queue", "scheduled"]);
    expect(Object.keys(defineWorker({ purgeUser() {} })).sort()).toEqual(["fetch", "purgeUser"]);
  });

  it("passes health() through, and maps its RootstockError to a response", async () => {
    const event = { deployment: "d1", version: "1.0.0" };
    const ctx = { waitUntil() {}, principal: { ...principal, kind: "app" as const, scopes: ["*"] } };
    expect(await defineWorker({ health() {} }).health!(event, env, ctx)).toBeUndefined();
    const failing = defineWorker({
      health() {
        throw new RootstockError("E_INTERNAL", "the database is not reachable");
      },
    });
    const res = (await failing.health!(event, env, ctx)) as Response;
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("the database is not reachable");
  });

  it("passes purge-user events with the app's principal", async () => {
    const seen: unknown[] = [];
    const worker = defineWorker({ purgeUser: (event, _env, ctx) => void seen.push(event.userId, ctx.principal.kind) });
    await worker.purgeUser!({ userId: "u9" }, env, { waitUntil() {}, principal: { ...principal, kind: "app" } });
    expect(seen).toEqual(["u9", "app"]);
  });

  it("names the missing scopes in full, with the reason the gateway gave", () => {
    const thrown = (p: Principal, ...scopes: string[]) => {
      try {
        requireScope(p, ...scopes);
      } catch (e) {
        return { code: (e as RootstockError).code, detail: (e as RootstockError).detail };
      }
      return undefined;
    };
    const p: Principal = { ...principal, appId: "com.acme.crm", target: "com.acme.notes", denied: { "notes.write": "consent", "notes.admin": "ceiling", "notes.share": "grant" } };
    expect(thrown(p, "notes.read")).toBeUndefined();
    expect(thrown(p, "notes.write")).toEqual({
      code: "E_CONSENT_REQUIRED",
      detail: { missing: ["notes.write"], permissions: ["app:com.acme.notes:notes.write"], appId: "com.acme.crm", userId: "u1", reason: "consent" },
    });
    // In the gateway's order: consent, then grant, then ceiling.
    expect(thrown(p, "notes.share", "notes.write")).toMatchObject({ code: "E_CONSENT_REQUIRED", detail: { missing: ["notes.share", "notes.write"], permissions: ["app:com.acme.notes:notes.write"], reason: "consent" } });
    expect(thrown(p, "notes.admin", "notes.share")).toMatchObject({ code: "E_SCOPE_NOT_GRANTED", detail: { permissions: ["app:com.acme.notes:notes.share"], reason: "grant" } });
    expect(thrown(p, "notes.admin")).toMatchObject({ code: "E_FORBIDDEN", detail: { permissions: ["app:com.acme.notes:notes.admin"], reason: "ceiling" } });
    // Not taken away by the gateway: the target does not offer it to this kind of caller.
    expect(thrown(p, "notes.other")).toEqual({
      code: "E_FORBIDDEN",
      detail: { missing: ["notes.other"], permissions: ["app:com.acme.notes:notes.other"], appId: "com.acme.crm", userId: "u1", reason: "principal", principal: "user" },
    });
    expect(thrown({ ...p, kind: "app", userId: undefined }, "notes.other")).toMatchObject({ detail: { reason: "principal", principal: "app" } });
    expect(thrown(p, "notes.other", "notes.admin")).toMatchObject({ detail: { permissions: ["app:com.acme.notes:notes.admin"], reason: "ceiling" } });
  });

  it("checks scopes and users", () => {
    expect(hasScope({ ...principal, scopes: ["*"] }, "anything")).toBe(true);
    expect(() => requireScope(principal, "notes.read")).not.toThrow();
    expect(requireUser(principal)).toBe("u1");
    expect(() => requireUser({ ...principal, userId: undefined })).toThrow(/signed-in/);
  });
});
