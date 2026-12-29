import { describe, expect, it } from "vitest";
import type { CallContext } from "@graftweb/host";
import { backend } from "../src/app.js";
import { describeForAI, rootstockProxy, type ProxyHost, type RootstockProxyOptions } from "../src/host.js";

type Impl = (...args: any[]) => unknown;

function fakeHost() {
  const methods = new Map<string, Impl>();
  const host: ProxyHost = {
    expose(name, fn) {
      methods.set(name, fn);
      return () => methods.delete(name);
    },
  };
  const ctx = (appId: string | null, version?: string): CallContext => ({
    caller: appId ? { kind: "app", appId, instanceId: "i1" } : { kind: "host" },
    ...(version ? { callerVersion: version } : {}),
    signal: new AbortController().signal,
    deadline: Infinity,
  });
  /** The app SDK's view: calls go to the host with the router's caller. */
  const app = (appId: string) => ({
    with: () => ({
      call: async (_t: "host", method: string, ...args: unknown[]) => {
        const fn = methods.get(method);
        if (!fn) throw new Error("no method " + method);
        return fn(...args, ctx(appId, "1.2.0"));
      },
    }),
  });
  return { host, methods, ctx, app };
}

function setup(extra: Partial<RootstockProxyOptions> = {}, respond?: (url: string, init: RequestInit) => Response) {
  const h = fakeHost();
  const requests: { url: string; init: RequestInit; headers: Headers }[] = [];
  const tokens: unknown[] = [];
  let n = 0;
  const proxy = rootstockProxy(h.host, {
    gateway: "https://rs.example.com/acme/",
    getToken: async (p) => {
      tokens.push(p);
      return { access_token: "t" + ++n, expires_in: 300 };
    },
    fetch: (async (url: string, init: RequestInit) => {
      requests.push({ url, init, headers: new Headers(init.headers) });
      return respond ? respond(url, init) : new Response("ok:" + url, { status: 200, headers: { "x-a": "1" } });
    }) as typeof fetch,
    ...extra,
  });
  return { ...h, proxy, requests, tokens };
}

describe("host proxy", () => {
  it("forwards with a token for the calling app and strips what the app may not set", async () => {
    const s = setup();
    const res = await backend(s.app("com.acme.notes")).fetch("/notes?open=1", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer stolen", "Rootstock-Principal": "{}", cookie: "a=b" },
      body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok:https://rs.example.com/acme/com.acme.notes/notes?open=1");
    expect(s.tokens).toEqual([{ azp: "com.acme.notes", target: "com.acme.notes" }]);
    const h = s.requests[0]!.headers;
    expect(h.get("authorization")).toBe("Bearer t1");
    expect(h.get("rootstock-principal")).toBeNull();
    expect(h.get("cookie")).toBeNull();
    expect(h.get("graft-app-version")).toBe("1.2.0");
    expect(s.requests[0]!.init.body).toBe('{"a":1}');
  });

  it("takes azp from the caller only, and caches tokens", async () => {
    const s = setup();
    const b = backend(s.app("com.acme.notes"), { target: "com.acme.crm" });
    await b.fetch("/a");
    await b.fetch("/b");
    expect(s.tokens).toEqual([{ azp: "com.acme.notes", target: "com.acme.crm" }]);
    // a forged azp in the request is not a field the proxy reads
    const fetchFn = s.methods.get("rootstock.fetch")!;
    await fetchFn({ path: "/", azp: "com.evil" }, s.ctx("com.acme.other"));
    expect(s.tokens[1]).toEqual({ azp: "com.acme.other", target: "com.acme.other" });
    await expect(fetchFn({ path: "/" }, s.ctx(null))).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
  });

  it("keeps requests within the backend", async () => {
    const s = setup();
    const fetchFn = s.methods.get("rootstock.fetch")!;
    for (const path of ["/../com.acme.crm/x", "//evil.com/x", "x", "/a/../../b"]) {
      await expect(fetchFn({ path }, s.ctx("com.acme.notes"))).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    }
    await expect(fetchFn({ path: "/", target: "Not An Id" }, s.ctx("com.acme.notes"))).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    await expect(fetchFn({ path: "/", method: "TRACE" }, s.ctx("com.acme.notes"))).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    await fetchFn({ path: "/a/../b" }, s.ctx("com.acme.notes"));
    expect(s.requests[0]!.url).toBe("https://rs.example.com/acme/com.acme.notes/b");
  });

  it("retries once with a fresh token on 401", async () => {
    let calls = 0;
    const s = setup({}, () => (++calls === 1 ? new Response("expired", { status: 401 }) : new Response("fine")));
    const res = await backend(s.app("com.acme.notes")).fetch("/x", { method: "PUT", body: "data" });
    expect(await res.text()).toBe("fine");
    expect(s.requests.map((r) => r.headers.get("authorization"))).toEqual(["Bearer t1", "Bearer t2"]);
    expect(s.requests[1]!.init.body).toBe("data");
  });

  it("onDenied: a 403 the host resolves is retried once with a new token", async () => {
    let user = "u1";
    let calls = 0;
    const denied = { error: { code: "E_CONSENT_REQUIRED", message: "consent", detail: { permissions: ["app:com.acme.crm:read"] } } };
    const seen: unknown[] = [];
    const s = setup(
      {
        user: () => user,
        onDenied: async (d) => {
          seen.push({ azp: d.azp, target: d.target, user: d.user, error: d.error, status: d.response.status, body: await d.response.json() });
          return "retry" as const;
        },
      },
      () => (++calls === 1 ? Response.json(denied, { status: 403 }) : new Response("fine")),
    );
    const b = backend(s.app("com.acme.notes"), { target: "com.acme.crm" });
    const res = await b.fetch("/x", { method: "PUT", body: "data" });
    expect(await res.text()).toBe("fine");
    expect(seen).toEqual([{ azp: "com.acme.notes", target: "com.acme.crm", user: "u1", error: denied.error, status: 403, body: denied }]);
    expect(s.requests.map((r) => [r.headers.get("authorization"), r.init.body])).toEqual([["Bearer t1", "data"], ["Bearer t2", "data"]]);
    // The new token is the one cached.
    await b.fetch("/y");
    expect(s.requests[2]!.headers.get("authorization")).toBe("Bearer t2");
    user = "u2";
    await b.fetch("/y");
    expect(s.requests[3]!.headers.get("authorization")).toBe("Bearer t3");
  });

  it("onDenied: pass, or a second 403, gives the app the response as the gateway sent it", async () => {
    const body = { error: { code: "E_SCOPE_NOT_GRANTED", message: "not granted" } };
    let answer: "retry" | "pass" | undefined = "pass";
    let denials = 0;
    const s = setup({ onDenied: () => (denials++, answer) }, () => Response.json(body, { status: 403, statusText: "Forbidden", headers: { "x-request-id": "r1" } }));
    const b = backend(s.app("com.acme.notes"));
    let res = await b.fetch("/x");
    expect([res.status, res.statusText, res.headers.get("x-request-id"), await res.json()]).toEqual([403, "Forbidden", "r1", body]);
    expect(s.requests).toHaveLength(1);
    answer = undefined;
    expect((await b.fetch("/x")).status).toBe(403);
    expect(s.requests).toHaveLength(2);
    // retry only once
    answer = "retry";
    res = await b.fetch("/x");
    expect([res.status, await res.json()]).toEqual([403, body]);
    expect(s.requests).toHaveLength(4);
    expect(denials).toBe(3);
  });

  it("onDenied is not asked about a body streamed as a stream, nor without onDenied", async () => {
    let denials = 0;
    const s = setup({ streamUploads: true, onDenied: () => (denials++, "retry" as const) }, () => new Response("no", { status: 403 }));
    const upload = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        c.close();
      },
    });
    const res = await backend(s.app("com.acme.notes")).fetch("/u", { method: "POST", body: upload, duplex: "half" } as RequestInit);
    expect([res.status, await res.text(), denials]).toEqual([403, "no", 0]);
  });

  it("invalidate drops the tokens that match, and tokens being fetched", async () => {
    let user = "u1";
    const s = setup({ user: () => user });
    const fetchFn = s.methods.get("rootstock.fetch")!;
    const auth = async (azp: string, target?: string) => {
      await fetchFn({ path: "/", ...(target ? { target } : {}) }, s.ctx(azp));
      return s.requests.at(-1)!.headers.get("authorization");
    };
    expect(await auth("com.acme.notes")).toBe("Bearer t1");
    expect(await auth("com.acme.notes", "com.acme.crm")).toBe("Bearer t2");
    s.proxy.invalidate({ target: "com.acme.crm" });
    expect(await auth("com.acme.notes")).toBe("Bearer t1");
    expect(await auth("com.acme.notes", "com.acme.crm")).toBe("Bearer t3");
    s.proxy.invalidate({ user: "u2" });
    expect(await auth("com.acme.notes", "com.acme.crm")).toBe("Bearer t3");
    s.proxy.invalidate({ azp: "com.acme.notes", user: "u1" });
    expect(await auth("com.acme.notes")).toBe("Bearer t4");
    s.proxy.invalidate();
    expect(await auth("com.acme.notes", "com.acme.crm")).toBe("Bearer t5");
    user = "u2";
    expect(await auth("com.acme.notes", "com.acme.crm")).toBe("Bearer t6");
  });

  it("a token that was being fetched when invalidated is used once but not cached", async () => {
    let release!: () => void;
    let n = 0;
    const s = setup({
      getToken: async () => {
        const i = ++n;
        if (i === 1) await new Promise<void>((r) => (release = r));
        return { access_token: "t" + i, expires_in: 300 };
      },
    });
    const b = backend(s.app("com.acme.notes"));
    const first = b.fetch("/a");
    await new Promise((r) => setTimeout(r, 0));
    s.proxy.invalidate();
    release();
    await first;
    await b.fetch("/b");
    expect(s.requests.map((r) => r.headers.get("authorization"))).toEqual(["Bearer t1", "Bearer t2"]);
  });

  it("streams response bodies and buffers request streams", async () => {
    const s = setup({}, (_u, init) => {
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode("data: 1\n\n"));
          c.enqueue(enc.encode("data: 2\n\n"));
          c.close();
        },
      });
      expect(init.body).toBeInstanceOf(Uint8Array);
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    const upload = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]));
        c.close();
      },
    });
    const res = await backend(s.app("com.acme.notes")).fetch("/events", { method: "POST", body: upload, duplex: "half" } as RequestInit);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe("data: 1\n\ndata: 2\n\n");
    expect((s.requests[0]!.init.body as Uint8Array).length).toBe(3);
  });

  it("caps buffered uploads", async () => {
    const s = setup({ maxUploadBytes: 2 });
    const upload = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]));
        c.close();
      },
    });
    await expect(backend(s.app("com.acme.notes")).fetch("/u", { method: "POST", body: upload, duplex: "half" } as RequestInit)).rejects.toMatchObject({ code: "E_MESSAGE_TOO_LARGE" });
  });

  it("hands out direct tokens only when allowed", async () => {
    const s = setup();
    expect(s.methods.has("rootstock.token")).toBe(false);
    const d = setup({ direct: (p) => p.target === p.azp });
    const b = backend(d.app("com.acme.notes"));
    expect(await b.token()).toMatchObject({ access_token: "t1", token_type: "Bearer", url: "https://rs.example.com/acme/com.acme.notes" });
    await expect(backend(d.app("com.acme.notes"), { target: "com.acme.crm" }).token()).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
  });

  it("surfaces token failures as Graft errors", async () => {
    const s = setup({ getToken: async () => Promise.reject(new Error("not signed in")) });
    await expect(backend(s.app("com.acme.notes")).fetch("/")).rejects.toMatchObject({ code: "E_REMOTE", message: expect.stringContaining("not signed in") });
  });

  it("keys the token cache by user when given", async () => {
    let user = "alice";
    const s = setup({ user: () => user });
    const b = backend(s.app("com.acme.notes"));
    await b.fetch("/a");
    user = "bob";
    await b.fetch("/a");
    await b.fetch("/a");
    expect(s.tokens.length).toBe(2);
    expect(s.requests.map((r) => r.headers.get("authorization"))).toEqual(["Bearer t1", "Bearer t2", "Bearer t2"]);
  });

  it("unregisters on dispose", () => {
    const s = setup({ direct: true });
    s.proxy.dispose();
    expect(s.methods.size).toBe(0);
  });
});

describe("describeForAI", () => {
  it("adds the backends to the host's description", async () => {
    const md = await describeForAI(
      { describeForAI: () => "# Host\n" },
      {
        forApp: "com.acme.notes",
        describe: async (id) => ({
          appId: id!,
          version: "1.0.0",
          deployment: { id: "d1", digest: "x", schemaVersion: 1 },
          scopes: { "notes.read": { description: "Read notes" } },
          api: { format: "openapi", document: { paths: { "/notes": { get: { summary: "List notes" } } } } },
        }),
      },
    );
    expect(md).toContain("## Backends (Rootstock)");
    expect(md).toContain("`notes.read`: Read notes");
    expect(md).toContain("`GET /notes`: List notes");
    expect(md).not.toContain("## Host API");
  });

  it("adds the host's API", async () => {
    const md = await describeForAI(
      { describeForAI: () => "# Host\n" },
      {
        describe: async () => undefined,
        host: async () => ({
          scopes: { "profile.read": { description: "The user's profile" } },
          api: { format: "openapi", document: { openapi: "3.1.0", paths: { "/profile": { get: { summary: "The user's profile" }, parameters: [] } } } },
        }),
      },
    );
    expect(md).toContain("## Host API (Rootstock)");
    expect(md).toContain("env.RS.host().fetch");
    expect(md).toContain("`host:profile.read`: The user's profile");
    expect(md).toContain("`GET /profile`: The user's profile");
    expect(md).not.toContain("PARAMETERS");
    expect(md).not.toContain("## Backends");
    const text = await describeForAI({ describeForAI: () => "# Host\n" }, { describe: async () => undefined, host: async () => ({ api: { format: "markdown", text: "Orders: GET /orders\n" } }) });
    expect(text).toContain("Orders: GET /orders");
    expect(await describeForAI({ describeForAI: () => "# Host\n" }, { describe: async () => undefined, host: async () => ({ scopes: {} }) })).toBe("# Host\n");
  });
});
