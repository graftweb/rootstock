import { createServer, type IncomingMessage } from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ExchangeRequest } from "@graftweb/rootstock-host";
import { packageDigest } from "@graftweb/rootstock-protocol";
import { deploy, readZip } from "../src/index.js";
import { startLocalHost } from "../src/serve.js";

const body = async (req: IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  return Buffer.concat(parts);
};

/** A fake gateway: the admin endpoints deploy uses, and an app that echoes what it got. */
async function fakeGateway() {
  const seen: { method: string; url: string; auth?: string; body: Buffer }[] = [];
  let polls = 0;
  const server = createServer(async (req, res) => {
    const b = await body(req);
    seen.push({ method: req.method!, url: req.url!, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body: b });
    const json = (status: number, v: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
    if (req.headers.authorization !== "Bearer k1" && req.url!.startsWith("/v1/")) return json(401, { error: { code: "E_UNAUTHENTICATED", message: "bad key", hint: "use k1" } });
    if (req.method === "PUT" && /^\/v1\/apps\/[^/]+\/packages\/[0-9a-f]{64}$/.test(req.url!)) {
      const digest = req.url!.split("/").pop();
      if ((await packageDigest(readZip(new Uint8Array(b)))) !== digest) return json(422, { error: { code: "E_PACKAGE_INVALID", message: "digest" } });
      return res.writeHead(204).end();
    }
    const d = { id: "dep1", appId: "com.example.notes", digest: "x", version: "0.1.0", schemaVersion: 1, createdAt: 1 };
    if (req.method === "POST" && req.url!.endsWith("/deployments")) return json(202, { ...d, status: "migrating" });
    if (req.method === "GET" && req.url!.endsWith("/deployments")) return json(200, { active: polls > 0 ? d.id : null, deployments: [{ ...d, status: ++polls > 1 ? "active" : "activating" }] });
    // Like Cloudflare: zstd when the request offers it.
    if (req.url === "/dev/com.example.notes/encoded") {
      if (/zstd/.test(req.headers["accept-encoding"] ?? "")) return res.writeHead(200, { "content-type": "application/json", "content-encoding": "zstd" }).end(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0]));
      return json(200, { encoding: req.headers["accept-encoding"] ?? null });
    }
    if (req.url!.startsWith("/dev/com.example.notes/")) return json(200, { path: req.url, auth: req.headers.authorization, user: req.headers["x-dev-user"] ?? null, body: b.toString() });
    json(404, { error: { code: "E_NOT_FOUND", message: req.url } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, seen, close: () => server.close() };
}

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rootstock-deploy-"));
  await mkdir(join(dir, "server"));
  await mkdir(join(dir, "migrations"));
  await writeFile(join(dir, "rootstock.json"), JSON.stringify({ rootstock: 1, id: "com.example.notes", version: "0.1.0", compatibilityDate: "2026-12-01", resources: { DB: { type: "sql" } } }));
  await writeFile(join(dir, "server/index.js"), "export default { fetch: () => new Response('hi') };\n");
  await writeFile(join(dir, "migrations/0001_init.sql"), "CREATE TABLE t (x);\n");
  return dir;
}

const closers: (() => void)[] = [];
afterAll(() => closers.forEach((c) => c()));

describe("deploy", () => {
  it("uploads, deploys and waits until active", async () => {
    const gw = await fakeGateway();
    closers.push(gw.close);
    const progress: string[] = [];
    const r = await deploy({ url: gw.url, key: "k1", source: await project(), onProgress: (m) => progress.push(m) });
    expect(r.deployment.status).toBe("active");
    expect(gw.seen.map((s) => s.method + " " + s.url.replace(/[0-9a-f]{64}/, "<digest>"))).toEqual([
      "PUT /v1/apps/com.example.notes/packages/<digest>",
      "POST /v1/apps/com.example.notes/deployments",
      "GET /v1/apps/com.example.notes/deployments",
      "GET /v1/apps/com.example.notes/deployments",
    ]);
    expect(JSON.parse(gw.seen[1]!.body.toString())).toEqual({ digest: r.digest });
    expect(progress.at(-1)).toBe("deployment dep1: active");
  });

  it("reports the gateway's error with its hint", async () => {
    const gw = await fakeGateway();
    closers.push(gw.close);
    await expect(deploy({ url: gw.url, key: "wrong", source: await project() })).rejects.toMatchObject({
      message: expect.stringContaining("401 E_UNAUTHENTICATED bad key"),
      hint: "use k1",
    });
  });
});

describe("local host", () => {
  it("issues tokens and forwards requests with them", async () => {
    const gw = await fakeGateway();
    closers.push(gw.close);
    const asked: unknown[] = [];
    const tokens = {
      exchange: async (r: ExchangeRequest) => {
        asked.push(r);
        return { access_token: "tok-" + (r.userId ?? "anon"), issued_token_type: "urn:ietf:params:oauth:token-type:access_token" as const, token_type: "Bearer" as const, expires_in: 300, scope: "", expiresAt: 0 };
      },
      clear: () => {},
    };
    const local = await startLocalHost({ port: 0, gateway: gw.url, tenant: "dev", issuer: "http://localhost", tokens, user: "alice", scope: "*" });
    closers.push(local.close);
    const t = await (await fetch(local.url + "/token", { method: "POST", body: JSON.stringify({ app: "com.example.notes", azp: "com.example.other" }) })).json();
    expect(t.access_token).toBe("tok-alice");
    expect(asked[0]).toEqual({ app: "com.example.notes", scope: "*", userId: "alice", azp: "com.example.other", via: "graft" });
    const r = await (await fetch(local.url + "/apps/com.example.notes/notes?x=1", { method: "POST", body: "hello", headers: { "x-dev-user": "bob" } })).json();
    expect(r).toEqual({ path: "/dev/com.example.notes/notes?x=1", auth: "Bearer tok-bob", user: null, body: "hello" });
    const anon = await (await fetch(local.url + "/apps/com.example.notes/", { headers: { "x-dev-user": "" } })).json();
    expect(anon.auth).toBe("Bearer tok-anon");
  });

  it("does not pass the client's accept-encoding on: the gateway's answer arrives decoded", async () => {
    const gw = await fakeGateway();
    closers.push(gw.close);
    const tokens = { exchange: async () => ({ access_token: "t", issued_token_type: "urn:ietf:params:oauth:token-type:access_token" as const, token_type: "Bearer" as const, expires_in: 300, scope: "", expiresAt: 0 }), clear: () => {} };
    const local = await startLocalHost({ port: 0, gateway: gw.url, tenant: "dev", issuer: "http://localhost", tokens, user: "alice", scope: "*" });
    closers.push(local.close);
    const res = await fetch(local.url + "/apps/com.example.notes/encoded", { headers: { "accept-encoding": "gzip, deflate, br, zstd" } });
    expect(res.headers.get("content-encoding")).toBeNull();
    const r = (await res.json()) as { encoding: string | null };
    expect(r.encoding ?? "").not.toContain("zstd");
  });
});
