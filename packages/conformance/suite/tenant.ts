/*
 * A fresh tenant per run, registered with the operator API, and helpers to deploy fixtures, grant
 * them what they ask for and call them as a user, an anonymous client or nobody.
 */
import { randomBytes } from "node:crypto";
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appOrigin, appUrl, packageDigest, type CanaryOptions, type Deployment, type DeployRequest, type ErrorBody, type Permission, type ResourceDecision, type TenantLocation } from "@graftweb/rootstock-protocol";
import { createAdminClient, createOperatorClient, createTokenClient, generateSigningKey, type AdminClient, type TokenClient } from "@graftweb/rootstock-host";
import { build } from "../../cli/src/build.js";
import { writeZip } from "../../cli/src/zip.js";
import type { Target } from "./target.js";

export interface Tenant {
  target: Target;
  tenantId: string;
  admin: AdminClient;
  tokens: TokenClient;
  /**
   * Upload and deploy a fixture, optionally as another app (`id` rewrites the manifest's id);
   * resolves when the deployment is active (or its canary runs). manifest: fields that replace the
   * fixture's own in rootstock.json before it is built.
   */
  deploy(fixture: string, options?: DeployFixtureOptions): Promise<Deployment>;
  /** Build and upload a fixture without deploying it; resolves to the app and the package's digest. */
  upload(fixture: string, options?: DeployFixtureOptions): Promise<{ appId: string; digest: string }>;
  /** Build a fixture without uploading it: the app, the package's digest and its .rootstock bytes. */
  pack(fixture: string, options?: DeployFixtureOptions): Promise<{ appId: string; digest: string; zip: Uint8Array }>;
  /** Deploy a digest (or "catalog:<digest>") the tenant can reach; resolves as deploy does. */
  deployDigest(appId: string, digest: string, options?: DeployFixtureOptions): Promise<Deployment>;
  /** Grant an app every permission and resource its active deployment asks for. */
  grantAll(appId: string, extra?: { app?: Permission[]; delegate?: Permission[]; resources?: Partial<ResourceDecision>[] }): Promise<void>;
  /** Call an app: as a user (default "alice"), anonymously with a client token, or with no credentials. */
  call(appId: string, path: string, init?: RequestInit & { as?: { userId?: string; scope?: string } | "anonymous" | "none" }): Promise<Response>;
  /** The same as call, on the app's own origin (the target must serve app origins). */
  callOrigin(appId: string, path: string, init?: RequestInit & { as?: { userId?: string; scope?: string } | "anonymous" | "none" }): Promise<Response>;
  /** The app's origin under the target's template. */
  origin(appId: string): Promise<string>;
  dispose(): Promise<void>;
}

export interface DeployFixtureOptions {
  app?: string;
  id?: string;
  manifest?: Record<string, unknown>;
  canary?: CanaryOptions;
  /** DeployRequest.grant and requireGrant. */
  grant?: DeployRequest["grant"];
  requireGrant?: boolean;
  /** Build with the source under source/ (BuildOptions.source). */
  source?: boolean;
}

const fixtureDir = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

export async function createTenant(target: Target, options: { location?: TenantLocation } = {}): Promise<Tenant> {
  const tenantId = "conf-" + randomBytes(4).toString("hex");
  const issuer = `https://conformance.invalid/${tenantId}`;
  const { key, publicJwk } = await generateSigningKey("EdDSA");
  const operator = createOperatorClient({ url: target.url, operatorKey: target.operatorKey });
  // For a cleanup step that runs even when this process does not get to dispose().
  if (process.env.CONFORMANCE_TENANT_LOG) await appendFile(process.env.CONFORMANCE_TENANT_LOG, tenantId + "\n");
  await operator.putTenant(tenantId, { issuer, jwks: { keys: [publicJwk] }, policy: { allowAnonymousClients: true }, ...(options.location ? { location: options.location } : {}) });
  const admin = createAdminClient({ url: target.url, tenantId, key });
  const tokens = createTokenClient({ url: target.url, issuer, key });

  async function pack(fixture: string, options: DeployFixtureOptions = {}): Promise<{ appId: string; digest: string; zip: Uint8Array }> {
    let dir = fixtureDir(fixture);
    let copy: string | undefined;
    if (options.manifest) {
      // Next to the fixture, so that its imports resolve as the fixture's own do.
      copy = await mkdtemp(join(fixtureDir(""), "." + fixture + "-"));
      await cp(dir, copy, { recursive: true });
      const path = join(copy, "rootstock.json");
      await writeFile(path, JSON.stringify({ ...(JSON.parse(await readFile(path, "utf8")) as object), ...options.manifest }, null, 2));
      dir = copy;
    }
    const built = await build({ dir, write: false, sourcemap: false, ...(options.source ? { source: true } : {}) }).finally(() => copy && rm(copy, { recursive: true, force: true }));
    let { digest, zip } = built;
    if (options.id) {
      const files = new Map(built.files);
      files.set("rootstock.json", new TextEncoder().encode(JSON.stringify({ ...built.manifest, id: options.id })));
      digest = await packageDigest(files);
      zip = writeZip(files);
    }
    return { appId: options.app ?? options.id ?? built.manifest.id, digest, zip };
  }

  async function upload(fixture: string, options: DeployFixtureOptions = {}): Promise<{ appId: string; digest: string }> {
    const { appId, digest, zip } = await pack(fixture, options);
    await admin.putPackage(appId, digest, zip as Uint8Array<ArrayBuffer>);
    return { appId, digest };
  }

  async function deploy(fixture: string, options: DeployFixtureOptions = {}): Promise<Deployment> {
    const { appId, digest } = await upload(fixture, options);
    return deployDigest(appId, digest, options);
  }

  async function deployDigest(appId: string, digest: string, options: DeployFixtureOptions = {}): Promise<Deployment> {
    let d = await admin.deploy(appId, {
      digest,
      ...(options.canary ? { canary: options.canary } : {}),
      ...(options.grant ? { grant: options.grant } : {}),
      ...(options.requireGrant ? { requireGrant: true } : {}),
    });
    const until = Date.now() + 60_000;
    while (d.status !== "active" && d.status !== "failed" && d.status !== "canary") {
      if (Date.now() > until) throw new Error(`deployment ${d.id} still ${d.status}`);
      await new Promise((r) => setTimeout(r, 250));
      d = (await admin.listDeployments(appId)).items.find((x) => x.id === d.id) ?? d;
    }
    if (d.status === "failed") throw Object.assign(new Error(`deployment failed: ${d.error?.code} ${d.error?.message}`), { code: d.error?.code });
    return d;
  }

  async function grantAll(appId: string, extra: Parameters<Tenant["grantAll"]>[1] = {}): Promise<void> {
    const ar = await admin.getAuthRequests(appId);
    const net: Permission[] = ar.requested.egress.map((o) => ({ resource: "net:" + o, access: ["fetch"] }));
    const pub: Permission[] = ar.requested.public.map((p) => ({ resource: "public:" + p, access: ["anonymous"] }));
    await admin.putGrant(
      appId,
      {
        app: [...ar.requested.app, ...net, ...pub, ...(extra.app ?? [])],
        delegate: [...ar.requested.delegate, ...(extra.delegate ?? [])],
        offline: ar.requested.offline,
        basedOnManifest: ar.manifestHash,
        note: "conformance",
      },
      ar.grant ? { ifMatch: ar.grant.revision } : {},
    );
    const states = (await admin.listResources(appId)).items;
    const overrides = new Map((extra.resources ?? []).map((r) => [r.binding, r]));
    const decisions: ResourceDecision[] = states.map((s) => ({ binding: s.binding, granted: true, ...(s.access ? { access: s.access } : {}), ...overrides.get(s.binding) }));
    if (decisions.length) await admin.putResources(appId, decisions);
  }

  async function authorized(appId: string, init: Parameters<Tenant["call"]>[2]): Promise<RequestInit> {
    const { as = {}, ...rest } = init ?? {};
    const headers = new Headers(rest.headers);
    if (as !== "none") {
      const t = await tokens.exchange(as === "anonymous" ? { app: appId } : { app: appId, userId: as.userId ?? "alice", ...(as.scope ? { scope: as.scope } : {}) });
      headers.set("authorization", "Bearer " + t.access_token);
    }
    return { ...rest, headers };
  }

  async function call(appId: string, path: string, init: Parameters<Tenant["call"]>[2] = {}): Promise<Response> {
    return fetch(appUrl(target.url, tenantId, appId, path), await authorized(appId, init));
  }

  async function origin(appId: string): Promise<string> {
    if (!target.appOrigin) throw new Error("the target serves no app origins");
    return appOrigin(target.appOrigin, tenantId, appId);
  }

  async function callOrigin(appId: string, path: string, init: Parameters<Tenant["call"]>[2] = {}): Promise<Response> {
    const url = new URL(path, await origin(appId));
    const req = await authorized(appId, init);
    return target.name === "workerd" ? onLocalHost(target.url, url, req) : fetch(url, req);
  }

  return {
    target,
    tenantId,
    admin,
    tokens,
    deploy,
    upload,
    pack,
    deployDigest,
    grantAll,
    call,
    callOrigin,
    origin,
    async dispose() {
      await operator.deleteTenant(tenantId).catch(() => {});
    },
  };
}

/**
 * A bodiless request to a host name that only the local workerd serves (*.localhost does not resolve
 * everywhere, and fetch() cannot set Host): sent to the gateway's address with that Host.
 */
function onLocalHost(gateway: string, url: URL, init: RequestInit): Promise<Response> {
  const local = new URL(gateway);
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, name) => (headers[name] = value));
  headers.host = url.host;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: local.hostname, port: local.port, path: url.pathname + url.search, method: init.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const out = new Headers();
        for (const [name, value] of Object.entries(res.headers)) for (const v of [value ?? []].flat()) out.append(name, v);
        resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), { status: res.statusCode ?? 0, headers: out }));
      });
    });
    req.on("error", reject);
    req.end();
  });
}

/** The Rootstock error code of a response, if its body is a Rootstock error. */
export async function errorCode(res: Response): Promise<string | undefined> {
  const text = await res.text();
  try {
    return (JSON.parse(text) as ErrorBody).error?.code;
  } catch {
    return undefined;
  }
}
