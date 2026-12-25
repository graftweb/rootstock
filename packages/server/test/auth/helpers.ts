import { signJwt } from "@graftweb/rootstock-protocol";
import type { RootstockManifest } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../../src/env.js";
import { AuthImpl } from "../../src/auth/auth.js";
import type { AuthBackend } from "../../src/auth/auth.js";
import { AuthState } from "../../src/auth/store.js";
import type { RemoteAuthState, SqlLike } from "../../src/auth/store.js";

interface DatabaseSync {
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] };
}

// Loaded at run time: Vite does not resolve node:sqlite, and the server's types are workers', not Node's.
const { DatabaseSync } = (globalThis as unknown as { process: { getBuiltinModule(id: string): { DatabaseSync: new (path: string) => DatabaseSync } } }).process.getBuiltinModule("node:sqlite");

export function sqlite(): SqlLike {
  const db = new DatabaseSync(":memory:");
  return { exec: (q, ...b) => ({ toArray: () => db.prepare(q).all(...b) }) };
}

function remote(state: AuthState): RemoteAuthState {
  return new Proxy({} as RemoteAuthState, {
    get: (_t, m: string) => async (...args: unknown[]) => structuredClone((state as unknown as Record<string, (...a: unknown[]) => unknown>)[m]!(...structuredClone(args))),
  });
}

export function memoryBackend(): AuthBackend & { states: Map<string, AuthState> } {
  const states = new Map<string, AuthState>();
  const get = (name: string) => {
    let s = states.get(name);
    if (!s) states.set(name, (s = new AuthState(sqlite())));
    return remote(s);
  };
  return { states, tenant: get, platform: () => get("__platform") };
}

export const URL_BASE = "https://rs.test";
export const ISSUER = "https://erp.acme.test";

export function testEnv(extra: Partial<PlatformEnv> = {}): PlatformEnv {
  return {
    ROOTSTOCK_URL: URL_BASE + "/",
    ROOTSTOCK_KEK: btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i))),
    ROOTSTOCK_ADMIN_KEYS: "acme:dev-admin-key, other:other-key",
    ROOTSTOCK_OPERATOR_KEY: "op-key",
    ...extra,
  } as PlatformEnv;
}

export async function hostKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { privateKey: pair.privateKey, publicJwk: { kty: pub.kty!, crv: pub.crv!, x: pub.x!, kid: "h1", alg: "EdDSA", use: "sig" } };
}

export const manifests: Record<string, RootstockManifest> = {
  "com.acme.crm": {
    rootstock: 1,
    id: "com.acme.crm",
    version: "1.0.0",
    compatibilityDate: "2026-12-01",
    auth: {
      scopes: {
        "contacts.read": {},
        "contacts.write": { principals: ["user"] },
        "admin.reindex": { principals: ["app", "host"] },
        "status.read": { principals: ["user", "anonymous"] },
      },
      requests: { app: ["app:com.acme.mail:send"], delegate: ["app:com.acme.mail:send", "host:profile.read"], offline: true },
      public: ["/webhooks/"],
    },
  },
  "com.acme.mail": {
    rootstock: 1,
    id: "com.acme.mail",
    version: "2.0.0",
    compatibilityDate: "2026-12-01",
    auth: { scopes: { send: {}, "outbox.read": { principals: ["user"] } } },
  },
  "com.acme.dash": { rootstock: 1, id: "com.acme.dash", version: "0.1.0", compatibilityDate: "2026-12-01" },
};

export async function setup(options: { policy?: Record<string, unknown> } = {}) {
  let now = Date.UTC(2026, 11, 25, 12, 0, 0);
  const clock = {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
  const backend = memoryBackend();
  const env = testEnv();
  const auth = new AuthImpl(env, { backend, now: clock.now, fetch: (() => Promise.reject(new Error("no network"))) as typeof fetch, manifest: async (_t, appId) => manifests[appId] });
  const host = await hostKey();
  const call = async (method: string, path: string, init: { body?: unknown; token?: string; headers?: Record<string, string> } = {}) => {
    const headers = new Headers(init.headers);
    if (init.token) headers.set("authorization", "Bearer " + init.token);
    let body: string | undefined;
    if (init.body !== undefined) {
      if (typeof init.body === "string") body = init.body;
      else {
        body = JSON.stringify(init.body);
        headers.set("content-type", "application/json");
      }
    }
    const req = new Request(URL_BASE + path, { method, headers, ...(body !== undefined ? { body } : {}) });
    const res = await auth.handle(req, new URL(req.url));
    if (!res) throw new Error("not an auth route: " + path);
    return res;
  };
  const reg = await call("PUT", "/v1/tenants/acme", {
    token: "op-key",
    body: { issuer: ISSUER, jwks: { keys: [host.publicJwk] }, hostUrl: "https://erp.acme.test/api", ...(options.policy ? { policy: options.policy } : {}) },
  });
  if (reg.status !== 200) throw new Error("register: " + (await reg.text()));
  let n = 0;
  const assertion = async (claims: Record<string, unknown>, header: { kid?: string } = { kid: "h1" }) => {
    const iat = Math.floor(clock.now() / 1000);
    return signJwt({ alg: "EdDSA", ...header }, { iss: ISSUER, aud: "rootstock", iat, exp: iat + 120, jti: "j" + ++n, scope: "*", ...claims }, host.privateKey);
  };
  const exchange = async (claims: Record<string, unknown>, app: string, scope?: string) => {
    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: await assertion(claims),
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      audience: "app:" + app,
      ...(scope !== undefined ? { scope } : {}),
    });
    return call("POST", "/v1/token", { body: form.toString(), headers: { "content-type": "application/x-www-form-urlencoded" } });
  };
  const token = async (claims: Record<string, unknown>, app: string, scope?: string) => {
    const res = await exchange(claims, app, scope);
    const body = (await res.json()) as { access_token?: string; error?: { code: string } };
    if (!body.access_token) throw new Error("exchange failed: " + JSON.stringify(body));
    return body.access_token;
  };
  const admin = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    call(method, path, { token: "dev-admin-key", ...(body !== undefined ? { body } : {}), ...(headers ? { headers } : {}) });
  const authenticate = (tok: string | undefined, appId: string, path = "/") => {
    const headers = new Headers();
    if (tok) headers.set("authorization", "Bearer " + tok);
    return auth.authenticate(new Request(URL_BASE + "/acme/" + appId + path, { headers }), { tenantId: "acme", appId, path }, manifests[appId]!);
  };
  return { auth, backend, clock, host, call, assertion, exchange, token, admin, authenticate };
}

export async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
  return "resolved";
}
