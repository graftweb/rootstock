/*
 * rootstock serve and rootstock dev: the platform worker on workerd, with a data directory.
 *
 * serve  starts workerd with the configuration @graftweb/rootstock-server generates.
 * dev    does the same with a local tenant, then builds and deploys the source directory on every change, grants
 *        it what it asks for, and runs a local host: POST /token signs a user assertion with the tenant's key
 *        and exchanges it for an access token; /apps/<appId>/<path> forwards a request with such a token.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { appUrl, type AuthRequests, type Permission, type ResourceDecision, type TokenResponse } from "@graftweb/rootstock-protocol";
import { readManifest } from "./build.js";
import { deploy } from "./deploy.js";
import { CliError, formatIssues } from "./report.js";

/** @graftweb/rootstock-server/workerd */
interface ServerWorkerd {
  workerdConfig(opts: {
    port: number;
    host?: string;
    dataDir: string;
    blobDir?: string;
    url: string;
    kek: string;
    adminKeys?: string;
    operatorKey?: string;
    workerScript: string;
  }): string;
}

/** The parts of @graftweb/rootstock-host dev uses. */
interface HostLib {
  generateSigningKey(alg?: "EdDSA" | "ES256"): Promise<{ key: unknown; publicJwk: JsonWebKey & { kid: string }; privateJwk: JsonWebKey }>;
  importSigningKey(privateJwk: JsonWebKey, opts?: { kid?: string; alg?: string }): Promise<unknown>;
  createTokenClient(o: { url: string; issuer: string; key: unknown }): {
    exchange(r: { app: string; userId?: string; scope?: string; azp?: string; via?: "graft" | "direct"; claims?: Record<string, unknown> }): Promise<TokenResponse>;
  };
  createOperatorClient(o: { url: string; operatorKey: string }): { putTenant(id: string, body: { issuer: string; jwks: { keys: JsonWebKey[] } }): Promise<unknown> };
}

async function importOptional<T>(specifier: string, what: string): Promise<T> {
  try {
    return (await import(specifier)) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") throw new CliError(what + " needs " + specifier.replace(/\/[^/]*$/, "").replace(/^(@[^/]+\/[^/]+).*/, "$1"), [], "npm install " + specifier.replace(/^(@[^/]+\/[^/]+).*/, "$1"));
    throw e;
  }
}

/** A secret kept in the data directory: generated on first use, readable by the owner only. */
async function persisted(file: string, make: () => string): Promise<string> {
  if (existsSync(file)) return (await readFile(file, "utf8")).trim();
  const value = make();
  await writeFile(file, value + "\n", { mode: 0o600 });
  await chmod(file, 0o600);
  return value;
}

export interface ServeOptions {
  port: number;
  host: string;
  dataDir: string;
  url: string;
  adminKeys?: string;
  operatorKey?: string;
  /** Inherit workerd's output (default) or keep it quiet. */
  quiet?: boolean;
}

export interface Running {
  url: string;
  operatorKey: string;
  child: ChildProcess;
  stop(): void;
}

export async function startWorkerd(o: ServeOptions): Promise<Running> {
  const server = await importOptional<ServerWorkerd>("@graftweb/rootstock-server/workerd", "rootstock serve");
  const workerScript = fileURLToPath(import.meta.resolve("@graftweb/rootstock-server/worker.js"));
  const { default: workerdBin } = await importOptional<{ default: string }>("workerd", "rootstock serve");
  await mkdir(o.dataDir, { recursive: true });
  const kek = process.env.ROOTSTOCK_KEK ?? (await persisted(join(o.dataDir, "kek"), () => randomBytes(32).toString("base64")));
  const operatorKey = o.operatorKey ?? process.env.ROOTSTOCK_OPERATOR_KEY ?? (await persisted(join(o.dataDir, "operator-key"), () => "op_" + randomBytes(24).toString("base64url")));
  const config = server.workerdConfig({
    port: o.port,
    host: o.host,
    dataDir: resolve(o.dataDir),
    url: o.url,
    kek,
    operatorKey,
    workerScript,
    ...(o.adminKeys ? { adminKeys: o.adminKeys } : {}),
  });
  const configFile = join(o.dataDir, "workerd.capnp");
  await writeFile(configFile, config);
  const child = spawn(workerdBin, ["serve", configFile, "--experimental"], { stdio: o.quiet ? "ignore" : ["ignore", "inherit", "inherit"] });
  const exited = new Promise<number>((r) => child.once("exit", (code) => r(code ?? 1)));
  const until = Date.now() + 15_000;
  for (;;) {
    const up = await fetch(o.url.replace(/\/+$/, "") + "/.well-known/jwks.json").then(
      () => true,
      () => false,
    );
    if (up) break;
    if (child.exitCode !== null || Date.now() > until) {
      child.kill();
      throw new CliError("workerd did not start" + (child.exitCode !== null ? " (exit " + (await exited) + ")" : ""), [], "Its output is above; the configuration is " + configFile + ".");
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { url: o.url, operatorKey, child, stop: () => child.kill() };
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** dev: grant the app everything its active deployment asks for, and every resource. Development only. */
async function grantAll(url: string, adminKey: string, appId: string): Promise<void> {
  const base = url.replace(/\/+$/, "") + "/v1/apps/" + encodeURIComponent(appId);
  const headers = { authorization: "Bearer " + adminKey, "content-type": "application/json" };
  const res = await fetch(base + "/auth-requests", { headers });
  if (!res.ok) throw new CliError("GET auth-requests → " + res.status + " " + (await res.text()).slice(0, 300));
  const ar = (await res.json()) as AuthRequests;
  const net: Permission[] = ar.requested.egress.map((o) => ({ resource: "net:" + o, access: ["fetch"] }));
  const pub: Permission[] = ar.requested.public.map((p) => ({ resource: "public:" + p, access: ["anonymous"] }));
  const grant = { appPermissions: [...ar.requested.app, ...net, ...pub], delegable: ar.requested.delegate, offline: ar.requested.offline, basedOnManifest: ar.manifestHash, note: "rootstock dev" };
  const g = await fetch(base + "/grant", { method: "PUT", headers: { ...headers, "if-match": String(ar.grant?.revision ?? 0) }, body: JSON.stringify(grant) });
  if (!g.ok) throw new CliError("PUT grant → " + g.status + " " + (await g.text()).slice(0, 300));
}

async function grantResources(url: string, adminKey: string, appId: string, bindings: string[]): Promise<void> {
  if (!bindings.length) return;
  const decisions: ResourceDecision[] = bindings.map((binding) => ({ binding, granted: true }));
  const r = await fetch(url.replace(/\/+$/, "") + "/v1/apps/" + encodeURIComponent(appId) + "/resources", {
    method: "PUT",
    headers: { authorization: "Bearer " + adminKey, "content-type": "application/json" },
    body: JSON.stringify(decisions),
  });
  if (!r.ok) throw new CliError("PUT resources → " + r.status + " " + (await r.text()).slice(0, 300));
}

/** KEY=VALUE lines of .dev.vars, set as the app's secrets in dev. */
async function devSecrets(dir: string): Promise<Record<string, string>> {
  const file = join(dir, ".dev.vars");
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trimStart().startsWith("#")) out[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1");
  }
  return out;
}

async function putSecrets(url: string, adminKey: string, appId: string, secrets: Record<string, string>): Promise<void> {
  for (const [name, value] of Object.entries(secrets)) {
    const r = await fetch(url.replace(/\/+$/, "") + "/v1/apps/" + encodeURIComponent(appId) + "/secrets/" + encodeURIComponent(name), {
      method: "PUT",
      headers: { authorization: "Bearer " + adminKey, "content-type": "application/json" },
      body: JSON.stringify({ value }),
    });
    if (!r.ok) throw new CliError("PUT secrets/" + name + " → " + r.status + " " + (await r.text()).slice(0, 300));
  }
}

export interface LocalHost {
  url: string;
  close(): void;
}

/**
 * The local host: what a host backend does, for development. Binds to loopback only; it hands out tokens to
 * whoever asks.
 */
export function startLocalHost(o: {
  port: number;
  gateway: string;
  tenant: string;
  issuer: string;
  tokens: ReturnType<HostLib["createTokenClient"]>;
  user: string;
  scope: string;
}): Promise<LocalHost> {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*", "access-control-expose-headers": "*" };
  const server = createServer(async (req, res) => {
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
    try {
      const u = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "OPTIONS") return res.writeHead(204).end();
      if (u.pathname === "/" && req.method === "GET") {
        return json(res, 200, { gateway: o.gateway.replace(/\/+$/, "") + "/" + o.tenant, tenant: o.tenant, issuer: o.issuer, user: o.user, token: "POST /token", proxy: "/apps/<appId>/<path>" });
      }
      if (u.pathname === "/token" && req.method === "POST") {
        const raw = (await readBody(req)).toString("utf8");
        const b = (raw ? JSON.parse(raw) : {}) as { app?: string; target?: string; sub?: string | null; scope?: string; azp?: string; via?: "graft" | "direct"; claims?: Record<string, unknown> };
        const app = b.app ?? b.target ?? b.azp;
        if (!app) return json(res, 400, { error: { code: "E_BAD_REQUEST", message: "app (the target app id) is required" } });
        const sub = b.sub === null ? undefined : (b.sub ?? o.user);
        const t = await o.tokens.exchange({ app, scope: b.scope ?? o.scope, ...(sub ? { userId: sub } : {}), ...(b.azp ? { azp: b.azp } : {}), via: b.via ?? (b.azp ? "graft" : "direct"), ...(b.claims ? { claims: b.claims } : {}) });
        return json(res, 200, t);
      }
      const m = /^\/apps\/([^/]+)(\/.*)?$/.exec(u.pathname);
      if (m) {
        const appId = decodeURIComponent(m[1]!);
        const user = req.headers["x-dev-user"];
        const sub = user === "" ? undefined : typeof user === "string" ? user : o.user;
        const t = await o.tokens.exchange({ app: appId, scope: o.scope, ...(sub ? { userId: sub } : {}), via: "direct" });
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && !["host", "connection", "authorization", "x-dev-user", "content-length"].includes(k)) headers.set(k, v);
        headers.set("authorization", "Bearer " + t.access_token);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await readBody(req));
        const r = await fetch(appUrl(o.gateway, o.tenant, appId, (m[2] ?? "/") + u.search), { method: req.method!, headers, ...(body ? { body } : {}) });
        const out: Record<string, string> = {};
        r.headers.forEach((v, k) => {
          if (k !== "content-encoding" && k !== "content-length" && k !== "transfer-encoding") out[k] = v;
        });
        res.writeHead(r.status, out);
        if (r.body) for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) res.write(c);
        return res.end();
      }
      json(res, 404, { error: { code: "E_NOT_FOUND", message: "GET /, POST /token, or /apps/<appId>/<path>" } });
    } catch (e) {
      json(res, 502, { error: { code: "E_INTERNAL", message: (e as Error).message } });
    }
  });
  return new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(o.port, "127.0.0.1", () => ok({ url: "http://localhost:" + o.port, close: () => server.close() }));
  });
}

export async function runServer(cmd: "serve" | "dev", argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      port: { type: "string", default: "8787" },
      host: { type: "string", default: "127.0.0.1" },
      data: { type: "string" },
      url: { type: "string" },
      entry: { type: "string" },
      tenant: { type: "string", default: "dev" },
      "host-port": { type: "string", default: "8788" },
      user: { type: "string", default: "dev-user" },
      scope: { type: "string", default: "*" },
    },
  });
  const port = Number(v.port);
  const dir = resolve(positionals[0] ?? ".");
  const dataDir = resolve(v.data ?? (cmd === "dev" ? join(dir, ".rootstock", "dev") : ".rootstock/data"));
  const url = v.url ?? process.env.ROOTSTOCK_URL ?? "http://localhost:" + port;
  if (cmd === "serve") {
    const adminKeys = process.env.ROOTSTOCK_ADMIN_KEYS;
    const run = await startWorkerd({ port, host: v.host!, dataDir, url, ...(adminKeys ? { adminKeys } : {}) });
    console.error("rootstock: " + url + "  data " + (relative(process.cwd(), dataDir) || "."));
    process.once("SIGINT", () => run.stop());
    process.once("SIGTERM", () => run.stop());
    return new Promise((r) => run.child.once("exit", (code) => r(code ?? 0)));
  }

  const host = await importOptional<HostLib>("@graftweb/rootstock-host", "rootstock dev");
  const tenant = v.tenant!;
  const hostPort = Number(v["host-port"]);
  const issuer = "http://localhost:" + hostPort;
  await mkdir(dataDir, { recursive: true });
  const adminKey = await persisted(join(dataDir, "admin-key"), () => "dev_" + randomBytes(24).toString("base64url"));
  const run = await startWorkerd({ port, host: v.host!, dataDir, url, adminKeys: tenant + ":" + adminKey });
  const stop = () => {
    run.stop();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const keyFile = join(dataDir, "host-key.json");
  let privateJwk: JsonWebKey, publicJwk: JsonWebKey & { kid: string };
  if (existsSync(keyFile)) ({ privateJwk, publicJwk } = JSON.parse(await readFile(keyFile, "utf8")));
  else {
    ({ privateJwk, publicJwk } = await host.generateSigningKey("EdDSA"));
    await writeFile(keyFile, JSON.stringify({ privateJwk, publicJwk }), { mode: 0o600 });
  }
  await host.createOperatorClient({ url, operatorKey: run.operatorKey }).putTenant(tenant, { issuer, jwks: { keys: [publicJwk] } });
  const key = await host.importSigningKey(privateJwk, { kid: publicJwk.kid });
  const tokens = host.createTokenClient({ url, issuer, key });
  const local = await startLocalHost({ port: hostPort, gateway: url, tenant, issuer, tokens, user: v.user!, scope: v.scope! });

  const deployOnce = async () => {
    const started = Date.now();
    try {
      const { manifest } = await readManifest(dir);
      await putSecrets(url, adminKey, manifest.id, await devSecrets(dir));
      const r = await deploy({ url, key: adminKey, source: dir, ...(v.entry ? { entry: v.entry } : {}) });
      await grantResources(url, adminKey, manifest.id, Object.keys(manifest.resources ?? {}));
      await grantAll(url, adminKey, manifest.id);
      console.error("deployed " + manifest.id + "@" + manifest.version + " " + r.digest.slice(0, 12) + " in " + (Date.now() - started) + " ms");
      console.error("  " + local.url + "/apps/" + manifest.id + "/   (as " + v.user + ")");
    } catch (e) {
      if (e instanceof CliError) console.error((e.issues.length ? formatIssues(e.issues) + "\n" : "") + "error: " + e.message + (e.hint ? "\n  hint: " + e.hint : ""));
      else console.error(e);
    }
  };
  console.error("rootstock dev: gateway " + url + "/" + tenant + "  local host " + local.url);
  await deployOnce();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const ignored = /(^|[/\\])(\.rootstock|node_modules|\.git)([/\\]|$)/;
  watch(dir, { recursive: true }, (_event, file) => {
    if (file && ignored.test(String(file))) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      running = running.then(deployOnce);
    }, 150);
  });
  return new Promise((r) => run.child.once("exit", (code) => r(code ?? 0)));
}
