// Unit tests of the notes backend, in Node.js with in-memory bindings: npx vitest run notes
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestEnv, type TestEnv } from "@graftweb/rootstock/testing";
import type { Env } from "../rootstock-env";
import worker from "../server/index";

const dir = new URL("..", import.meta.url).pathname;
let t: TestEnv<Env>;
beforeEach(async () => {
  t = await createTestEnv<Env>({ dir });
});
afterEach(() => t.close());

const post = (text: unknown, principal = {}) => t.fetch(worker, "/notes", { method: "POST", body: JSON.stringify({ text }), principal });

describe("notes", () => {
  it("keeps each user's notes apart", async () => {
    expect((await post("for alice", { userId: "alice" })).status).toBe(201);
    expect((await post("for bob", { userId: "bob" })).status).toBe(201);
    const list = (await (await t.fetch(worker, "/notes", { principal: { userId: "alice" } })).json()) as { notes: { text: string }[] };
    expect(list.notes.map((n) => n.text)).toEqual(["for alice"]);
  });

  it("checks scopes, the user and the input", async () => {
    expect((await post("x", { scopes: ["notes.read"] })).status).toBe(403);
    expect((await t.fetch(worker, "/notes", { principal: "anonymous" })).status).toBe(401);
    expect((await post("")).status).toBe(400);
  });

  it("deletes only the user's own notes", async () => {
    const { id } = (await (await post("mine", { userId: "alice" })).json()) as { id: number };
    expect((await t.fetch(worker, "/notes/" + id, { method: "DELETE", principal: { userId: "bob" } })).status).toBe(404);
    expect((await t.fetch(worker, "/notes/" + id, { method: "DELETE", principal: { userId: "alice" } })).status).toBe(204);
  });
});
