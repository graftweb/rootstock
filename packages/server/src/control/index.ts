/*
 * The control plane: package upload, deployments (migrate, smoke check, then switch the active
 * pointer, or run a canary first), rollback with a schema guard, draft promotion, uninstall,
 * history and describe, and the circuit breaker that suspends an app after repeated timeouts,
 * limit errors or restarts; and the data lifecycle (purge after the retention period or on request,
 * tenant deletion, user purge).
 */
import {
  CATALOG_PREFIX,
  DEFAULT_MAIN,
  DEFAULT_MIGRATIONS,
  DIGEST_PATTERN,
  MANIFEST_FILE,
  PACKAGE_MEDIA_TYPE,
  RootstockError,
  SOURCE_DIR,
  TENANT_ID_PATTERN,
  draftBase,
  isAppId,
  listMigrations,
  packageDigestOfHashes,
  sha256Hex,
  schemaVersion,
  sourceDigestOfHashes,
  validateManifest,
  type AppDataPurge,
  type AppDataStatus,
  type AppDescription,
  type AppSuspension,
  type BreakerAlertEvent,
  type CanaryOptions,
  type CanaryRequest,
  type DataExport,
  type Deployment,
  type DeploymentCheck,
  type AppGrant,
  type AppGrantInput,
  type DeploymentGroup,
  type DeploymentGroupItemRequest,
  type DeploymentGroupRollbackRequest,
  type DeployRequest,
  type PackageInfo,
  type RestoreRequest,
  type RollbackRequest,
  type RootstockManifest,
  type StrikeKind,
  type StrikeRequest,
  type TenantLocation,
  type TenantPlacement,
  type UserPurgeResult,
} from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../env.js";
import { knowsLocation, objectStub, rememberLocation } from "../objects.js";
import { retryRead } from "../retry.js";
import type { ActiveApp, Control, ControlDeps, RestorePoint } from "../internal.js";
import { BREAKER, STRIKE_KINDS, breakerPolicy, type BreakerPolicy } from "./breaker.js";
import type { BreakerChange, CanaryEnd, PackageChunk, Pointer, ProbeTicket, RegistryObject, Result, StoredPackage, StrikeInput } from "./registry.js";
import { logObject } from "../observe/index.js";
import { PLATFORM_OBJECT as PLATFORM_AUTH } from "../auth/auth.js";
import { colo, requestColo } from "../colo.js";
import { readLimited, safeDecode } from "../http.js";
import { resourceObjectName } from "../infra/names.js";
import { checkWithinCeiling, describeAppLimits, parseAppLimitSettings, type AppLimitSettings, type StoredAppRateLimits } from "../ratelimit.js";
import { zipEntries } from "./zip.js";
import { largeOp } from "../largeops.js";
import { zipStream, type ZipEntry } from "../infra/zip.js";

/** Response header of GET /packages/{digest|active}: the package's digest. */
export const PACKAGE_DIGEST_HEADER = "Rootstock-Package-Digest";
/** Response header of GET /packages/{digest|active}/source: the source's digest (sourceDigest). */
export const SOURCE_DIGEST_HEADER = "Rootstock-Source-Digest";

export { RegistryObject } from "./registry.js";
export { BREAKER, breakerPolicy } from "./breaker.js";

/** Upload limits. */
export const PACKAGE_LIMITS = { maxUploadBytes: 10 << 20, maxEntries: 1000, maxBytes: 50 << 20 };
/** Package files are stored in rows of at most this many bytes (SQLite rows hold at most 2 MB). */
const PACKAGE_CHUNK = 1 << 20;
/** Unpacked bytes sent to the registry per call while an upload is read. */
const STAGE_BATCH_BYTES = 4 << 20;
/** How long an isolate trusts its copy of an active pointer: the switch window. */
export const POINTER_TTL_MS = 1000;
/** Tries at configuring schedules and queues once the pointer switched. */
const INFRA_ACTIVATE_ATTEMPTS = 3;
/** Files the loader gets as modules. */
const MODULE_PATTERN = /\.(m?js|json|wasm)$/;
/** Defaults and bounds of a canary (DeployRequest.canary). */
export const CANARY = { requests: 100, maxErrorRate: 0.05, minutes: 30, maxMinutes: 1440, maxRequests: 1_000_000 } as const;
/** Package paths the runtime uses for its own modules. */
const RESERVED_PREFIX = "__rootstock/";
/** The REGISTRY object of the operator's catalog: no tenant id can be this name. */
const CATALOG_REGISTRY = "_catalog";
/** How long an uninstalled app's data is kept when ROOTSTOCK_RETENTION_DAYS is not set. */
export const DEFAULT_RETENTION_DAYS = 30;
/** Most apps in one deployment group. */
export const MAX_GROUP_APPS = 32;
/** Apps asked at the same time by a user purge. */
const PURGE_USER_CONCURRENCY = 4;
/** Optional API descriptions a package can ship for describe. */
const API_FILES = { openapi: "api/openapi.json", markdown: "api/README.md" } as const;

type Registry = DurableObjectStub<RegistryObject>;

interface PointerEntry {
  at: number;
  value: Pointer | null;
}

// Isolate caches. Pointers expire quickly; package content never changes for a digest.
const pointers = new Map<string, PointerEntry>();
const contents = new Map<string, { modules: ActiveApp["modules"]; mainModule: string }>();
const MAX_CONTENTS = 64;

/** Control with what only the gateway and the runtime use. */
export interface PlatformControl extends Control {
  /** Whether the app was ever deployed: tells "no such app" (404) from "no active deployment" (503). */
  exists(tenantId: string, appId: string): Promise<boolean>;
  /** The operator's part of control (POST /v1/tenants/{t}/apps/{a}/strikes); the caller has checked the operator key. */
  handleOperator(request: Request, url: URL): Promise<Response | undefined>;
  /** Every app of a tenant (app origins resolve their keys with it). */
  appIds(tenantId: string): Promise<string[]>;
  /** The tenant was deleted: uninstall its apps and delete their data in the background. */
  deleteTenant(tenantId: string): Promise<void>;
  /** The tenant was registered: its registry is created where the location says, and keeps it for the other isolates. */
  placeTenant(tenantId: string, location: TenantLocation | undefined): Promise<void>;
  /** Make sure this isolate knows the tenant's location before an admin request creates any of its objects. */
  knowLocation(tenantId: string): Promise<void>;
}

/** When the data of an app uninstalled now is purged; null: kept until DELETE /data. */
export function purgeTime(env: Pick<PlatformEnv, "ROOTSTOCK_RETENTION_DAYS">, now: number): number | null {
  const raw = env.ROOTSTOCK_RETENTION_DAYS;
  const days = raw === undefined || raw === "" ? DEFAULT_RETENTION_DAYS : Number(raw);
  if (!Number.isFinite(days) || days < 0) throw new RootstockError("E_INTERNAL", "ROOTSTOCK_RETENTION_DAYS must be a number of days, 0 to keep data until it is deleted");
  return days === 0 ? null : now + Math.round(days * 86_400_000);
}

export function createControl(env: PlatformEnv, deps: ControlDeps): PlatformControl {
  const registry = (tenantId: string): Registry => objectStub(env, "REGISTRY", tenantId) as unknown as Registry;
  /** The operator's catalog: packages every tenant can deploy by digest, stored once. */
  const catalog = (): Registry => objectStub(env, "REGISTRY", CATALOG_REGISTRY) as unknown as Registry;
  /** A package's files: the tenant's own, or the catalog's for a package the tenant took from it. */
  async function filesOf(tenantId: string, digest: string, prefixes?: string[]): Promise<Record<string, Uint8Array>> {
    const own = (await registry(tenantId).packageFiles(digest, prefixes)) as Record<string, Uint8Array> | null;
    return own ?? ((await catalog().packageFiles(digest, prefixes)) as Record<string, Uint8Array>);
  }
  let policy: BreakerPolicy | undefined;
  const breaker = () => {
    if (!policy) {
      try {
        policy = breakerPolicy(env.ROOTSTOCK_BREAKER);
      } catch (e) {
        // A typo must not switch the breaker off: keep the defaults, and say so.
        console.error("rootstock: " + (e as Error).message + "; using the default circuit breaker policy");
        policy = BREAKER;
      }
    }
    return policy;
  };

  async function pointer(tenantId: string, appId: string, fresh = false) {
    const key = tenantId + "/" + appId;
    const hit = pointers.get(key);
    if (!fresh && hit && Date.now() - hit.at < POINTER_TTL_MS) return hit.value;
    const value = (await retryRead(() => registry(tenantId).active(appId, breaker()))) as PointerEntry["value"];
    pointers.set(key, { at: Date.now(), value });
    if (value) rememberLocation(tenantId, value.location);
    return value;
  }

  /** Where a registered tenant's objects run; their own outbound requests tell (colo.ts). Only on Cloudflare. */
  async function placement(request: Request, tenantId: string, appIds: string[]): Promise<TenantPlacement> {
    if (!TENANT_ID_PATTERN.test(tenantId)) throw new RootstockError("E_REQUEST_INVALID", "not a valid tenant id");
    for (const appId of appIds) if (!isAppId(appId)) throw new RootstockError("E_REQUEST_INVALID", appId + " is not an app id");
    // Asking an object creates it: only a registered tenant's.
    const platform = objectStub(env, "AUTH", PLATFORM_AUTH) as unknown as { run(method: string, args: unknown[]): Promise<string[]> };
    if (!(await platform.run("tenantIds", [])).includes(tenantId)) throw new RootstockError("E_NOT_FOUND", "no tenant " + tenantId);
    const hint = ((await registry(tenantId).location()) as string | null) ?? undefined;
    const out: TenantPlacement = { tenantId, platform: "workerd", ...(hint ? { hint: hint as TenantPlacement["hint"] } : {}) };
    const databases: [string, string[]][] = [];
    for (const appId of appIds) {
      const p = await pointer(tenantId, appId, true);
      if (!p) throw new RootstockError("E_NO_DEPLOYMENT", appId + " has no active deployment", { appId });
      databases.push([appId, Object.entries(p.manifest.resources ?? {}).filter(([, r]) => r.type === "sql").map(([b]) => b)]);
    }
    // A request through a service binding has no request.cf: the configuration says it is Cloudflare, and the
    // gateway's own outbound request where it runs.
    const fromRequest = requestColo(request);
    if (fromRequest === undefined && env.ROOTSTOCK_PLATFORM !== "cloudflare") return out;
    const gateway = fromRequest ?? (await colo()) ?? undefined;
    const sql = (name: string) => objectStub(env, "SQL", name) as unknown as { colo(): Promise<string | null> };
    const apps: Record<string, Record<string, string | null>> = {};
    for (const [appId, bindings] of databases) {
      apps[appId] = Object.fromEntries(await Promise.all(bindings.map(async (b) => [b, await sql(resourceObjectName(tenantId, appId, "sql", b)).colo()] as const)));
    }
    return {
      ...out,
      platform: "cloudflare",
      ...(gateway !== undefined ? { gateway } : {}),
      registry: (await registry(tenantId).colo()) as string | null,
      auth: await (objectStub(env, "AUTH", tenantId) as unknown as { colo(): Promise<string | null> }).colo(),
      ...(appIds.length > 0 ? { apps } : {}),
    };
  }

  async function placeTenant(tenantId: string, location: TenantLocation | undefined): Promise<void> {
    rememberLocation(tenantId, location?.hint);
    await registry(tenantId).setLocation(location?.hint ?? null);
  }

  async function knowLocation(tenantId: string): Promise<void> {
    if (knowsLocation(tenantId)) return;
    const hint = (await retryRead(() => registry(tenantId).location())) as string | null;
    rememberLocation(tenantId, hint ?? undefined);
  }

  async function content(tenantId: string, digest: string, manifest: RootstockManifest) {
    const key = tenantId + "/" + digest;
    let hit = contents.get(key);
    if (!hit) {
      hit = toModules(await retryRead(() => filesOf(tenantId, digest)), manifest);
      if (contents.size >= MAX_CONTENTS) contents.delete(contents.keys().next().value!);
      contents.set(key, hit);
    }
    return hit;
  }

  async function active(tenantId: string, appId: string, options: { split?: boolean } = {}): Promise<ActiveApp | undefined> {
    const p = await pointer(tenantId, appId);
    if (!p) return undefined;
    // A request goes to the canary with its share; the active deployment's suspension does not hold the canary back.
    if (options.split && p.canary && Math.random() * 100 < p.canary.percent) {
      const c = p.canary;
      return { deployment: c.deployment, manifest: c.manifest, ...(await content(tenantId, c.deployment.digest, c.manifest)), canary: true, ...(p.rateLimits ? { rateLimits: p.rateLimits } : {}) };
    }
    const { modules, mainModule } = await content(tenantId, p.deployment.digest, p.manifest);
    const app: ActiveApp = { deployment: p.deployment, manifest: p.manifest, modules, mainModule };
    if (p.suspended) app.suspended = p.suspended;
    if (p.rateLimits) app.rateLimits = p.rateLimits;
    return app;
  }

  /** A promoted canary takes over the schedules and queues; any end changes the pointer. */
  async function ended(tenantId: string, end: CanaryEnd | null): Promise<void> {
    if (!end) return;
    pointers.delete(tenantId + "/" + end.deployment.appId);
    if (end.outcome === "promoted") await activateInfra(tenantId, end.deployment.appId, end.deployment.id, end.manifest);
  }

  /** After the pointer switched: configure schedules and queues (idempotent), retried before giving up. */
  async function activateInfra(tenantId: string, appId: string, deployment: string, manifest: RootstockManifest): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await deps.infra.activate(tenantId, appId, manifest);
      } catch (e) {
        if (attempt >= INFRA_ACTIVATE_ATTEMPTS) {
          throw new RootstockError("E_INTERNAL", "the deployment is active, but its schedules and queues could not be configured; deploy it again to retry", { deployment, cause: String(e) });
        }
        await new Promise((r) => setTimeout(r, 250 * attempt));
      }
    }
  }

  async function canaryOutcome(tenantId: string, appId: string, deployment: string, failed: boolean): Promise<void> {
    try {
      await ended(tenantId, (await registry(tenantId).canaryOutcome(appId, deployment, failed)) as CanaryEnd | null);
    } catch (e) {
      // Counting is best effort; the deadline still decides the canary.
      console.error(JSON.stringify({ rootstock: "error", tenantId, appId, message: "could not count a canary request", cause: String(e) }));
    }
  }

  async function decideCanary(tenantId: string, appId: string, body: CanaryRequest): Promise<Deployment> {
    if (body?.action !== "promote" && body?.action !== "abort") throw new RootstockError("E_REQUEST_INVALID", 'the canary needs { action: "promote" | "abort" }');
    const end = unwrap((await registry(tenantId).decideCanary(appId, body.action)) as Result<CanaryEnd>);
    await ended(tenantId, end);
    return end.deployment;
  }

  /** Load the deployment before it takes traffic and deliver it the health event. */
  async function smoke(tenantId: string, deployment: Deployment, manifest: RootstockManifest): Promise<DeploymentCheck> {
    if (!deps.check) return { result: "none", status: 0, wallMs: 0 };
    return deps.check(tenantId, { deployment, manifest, ...(await content(tenantId, deployment.digest, manifest)) });
  }

  async function strike(tenantId: string, appId: string, input: StrikeInput): Promise<void> {
    try {
      await record(tenantId, appId, input);
    } catch {
      // The breaker is a safety net: failing to count must not change the answer the caller gets.
    }
  }

  async function record(tenantId: string, appId: string, input: StrikeInput): Promise<AppSuspension | null> {
    const r = (await registry(tenantId).strike(appId, input, breaker())) as { state: AppSuspension; change?: BreakerChange } | null;
    if (r?.change) await changed(tenantId, r.change);
    return r?.state ?? null;
  }

  async function probe(tenantId: string, appId: string, deployment: string, requestId: string, leaseMs: number): Promise<ProbeTicket> {
    const ticket = (await registry(tenantId).probe(appId, deployment, requestId, leaseMs, breaker())) as ProbeTicket;
    // Resumed meanwhile: this isolate's pointer is stale.
    if (ticket.allowed && !ticket.probe) pointers.delete(tenantId + "/" + appId);
    return ticket;
  }

  async function probeDone(tenantId: string, appId: string, requestId: string, passed: boolean): Promise<void> {
    try {
      const change = (await registry(tenantId).probeDone(appId, requestId, passed, breaker())) as BreakerChange | null;
      if (change) await changed(tenantId, change);
    } catch {
      // An unreported probe frees its place when its lease ends.
    }
  }

  /** A suspension or a resumption: this isolate sees it at once (others within the pointer's TTL); the app's log and the tenant's webhook hear of it. */
  async function changed(tenantId: string, change: BreakerChange): Promise<void> {
    pointers.delete(tenantId + "/" + change.appId);
    const s = change.suspension;
    const message =
      change.type === "app.resumed"
        ? "the circuit breaker resumed the app: its probes passed"
        : "the circuit breaker suspended the app" +
          (s?.reason.probe ? " again: a probe failed (" + s.reason.kind + ")" : ": " + s?.reason.strikes + " " + s?.reason.kind + " strikes within " + Math.round((s?.reason.windowMs ?? 0) / 1000) + " s") +
          (s?.retryAt ? "; probes from " + new Date(s.retryAt).toISOString() : "; until it is redeployed or resumed");
    const event: BreakerAlertEvent = { id: crypto.randomUUID(), type: change.type, tenantId, appId: change.appId, deployment: change.deployment, occurredAt: change.at, ...(s ? { suspension: s } : {}) };
    console.warn(JSON.stringify({ rootstock: "alert", tenantId, appId: change.appId, resource: "breaker", type: change.type, deployment: change.deployment, message }));
    try {
      await logObject(env, tenantId, change.appId).breakerAlert(event, message);
    } catch (e) {
      console.error(JSON.stringify({ rootstock: "error", tenantId, appId: change.appId, message: "could not record a circuit breaker alert", cause: String(e) }));
    }
  }

  /** An app's own rate limits or its ceiling: replaced (or cleared with null), then all of them as they apply. */
  async function setRateLimits(tenantId: string, appId: string, part: "overrides" | "ceiling", value: AppLimitSettings | null): Promise<Response> {
    const reg = registry(tenantId);
    if (part === "overrides" && value) {
      const stored = (await reg.rateLimitSettings(appId)) as StoredAppRateLimits | null;
      if (!stored) throw new RootstockError("E_NOT_FOUND", "the app was never deployed", { appId });
      checkWithinCeiling(env, stored, value);
    }
    const next = (await reg.setRateLimitSettings(appId, part, value)) as StoredAppRateLimits | null;
    if (!next) throw new RootstockError("E_NOT_FOUND", "the app was never deployed", { appId });
    pointers.delete(tenantId + "/" + appId);
    return Response.json(describeAppLimits(env, appId, next));
  }

  async function handleOperator(request: Request, url: URL): Promise<Response | undefined> {
    if (url.pathname === "/v1/catalog/packages") {
      if (request.method !== "GET") return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: "GET" } });
      return Response.json({ items: ((await catalog().listPackages()) as StoredPackage[]).map(describePackage) });
    }
    const k = /^\/v1\/catalog\/packages\/([^/]+)$/.exec(url.pathname);
    if (k) {
      const digest = safeDecode(k[1]!) ?? "";
      if (request.method === "PUT") return upload(request, catalog(), digest);
      if (request.method !== "GET") return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: "GET, PUT" } });
      if (!DIGEST_PATTERN.test(digest)) throw new RootstockError("E_REQUEST_INVALID", "the digest must be 64 lowercase hex digits");
      const pkg = (await catalog().hasPackage(digest)) as StoredPackage | null;
      if (!pkg) throw new RootstockError("E_NOT_FOUND", "no package with this digest in the catalog", { digest });
      return packageZip(pkg, (await catalog().packageFiles(digest)) as Record<string, Uint8Array>, pkg.manifest.id);
    }
    const pl = /^\/v1\/tenants\/([^/]+)\/placement$/.exec(url.pathname);
    if (pl) {
      if (request.method !== "GET") return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: "GET" } });
      return Response.json(await placement(request, safeDecode(pl[1]!) ?? "", url.searchParams.getAll("app")));
    }
    const c = /^\/v1\/tenants\/([^/]+)\/apps\/([^/]+)\/rate-limit-ceiling$/.exec(url.pathname);
    if (c) {
      const tenantId = safeDecode(c[1]!) ?? "";
      const appId = safeDecode(c[2]!) ?? "";
      if (!TENANT_ID_PATTERN.test(tenantId) || !isAppId(appId)) throw new RootstockError("E_REQUEST_INVALID", "not a valid tenant or app id");
      if (request.method === "PUT") return setRateLimits(tenantId, appId, "ceiling", parseAppLimitSettings(await json(request)));
      if (request.method === "DELETE") return setRateLimits(tenantId, appId, "ceiling", null);
      return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: "PUT, DELETE" } });
    }
    const m = /^\/v1\/tenants\/([^/]+)\/apps\/([^/]+)\/strikes$/.exec(url.pathname);
    if (!m) return undefined;
    if (request.method !== "POST") return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: "POST" } });
    const tenantId = safeDecode(m[1]!) ?? "";
    const appId = safeDecode(m[2]!) ?? "";
    if (!TENANT_ID_PATTERN.test(tenantId) || !isAppId(appId)) throw new RootstockError("E_REQUEST_INVALID", "not a valid tenant or app id");
    const body = await json<StrikeRequest>(request);
    if (!STRIKE_KINDS.includes(body?.kind)) throw new RootstockError("E_REQUEST_INVALID", "a strike needs { kind: " + STRIKE_KINDS.map((k) => JSON.stringify(k)).join(" | ") + " }");
    for (const key of ["deployment", "requestId", "cause"] as const) {
      if (body[key] !== undefined && typeof body[key] !== "string") throw new RootstockError("E_REQUEST_INVALID", key + " must be a string");
    }
    const deployment = body.deployment ?? (await pointer(tenantId, appId, true))?.deployment.id;
    if (!deployment) throw new RootstockError("E_NO_DEPLOYMENT", "the app has no active deployment", { appId });
    const state = await record(tenantId, appId, { kind: body.kind, deployment, ...(body.requestId ? { requestId: body.requestId } : {}), ...(body.cause ? { cause: body.cause } : {}) });
    if (!state) throw new RootstockError("E_CONFLICT", "the deployment is not the active one", { deployment });
    return Response.json(state);
  }

  /** Upload a package into a tenant's registry, for appId, or into the catalog (no appId). */
  async function upload(request: Request, reg: Registry, digest: string, appId?: string): Promise<Response> {
    if (!DIGEST_PATTERN.test(digest)) throw new RootstockError("E_REQUEST_INVALID", "the digest must be 64 lowercase hex digits");
    const existing = (await reg.hasPackage(digest)) as StoredPackage | null;
    if (existing) {
      if (appId !== undefined) checkOwner(existing.manifest, appId);
      return Response.json(describePackage(existing), { status: 200 });
    }
    // Only the ZIP and one unpacked file at a time are in memory; files go to the registry in batches as they are unpacked.
    return largeOp(env, async () => {
      const body = await readLimited(request, PACKAGE_LIMITS.maxUploadBytes);
      const upload = crypto.randomUUID();
      const hashes: [string, string][] = [];
      let manifestFile: Uint8Array | undefined;
      let size = 0;
      let batch: PackageChunk[] = [];
      let batchBytes = 0;
      const flush = async () => {
        if (batch.length) await reg.stagePackageFiles(upload, batch);
        batch = [];
        batchBytes = 0;
      };
      try {
        for await (const [path, data] of zipEntries(body, PACKAGE_LIMITS)) {
          if (path.startsWith(RESERVED_PREFIX)) throw new RootstockError("E_PACKAGE_INVALID", "paths under " + RESERVED_PREFIX + " are reserved for the platform", { path });
          if (path.endsWith(".json") && path !== MANIFEST_FILE && !path.startsWith(SOURCE_DIR)) {
            try {
              JSON.parse(new TextDecoder().decode(data));
            } catch {
              throw new RootstockError("E_PACKAGE_INVALID", path + " is not valid JSON", { path });
            }
          }
          if (path === MANIFEST_FILE) manifestFile = data;
          hashes.push([path, await sha256Hex(data)]);
          size += data.byteLength;
          for (let i = 0, chunk = 0; i < data.byteLength || chunk === 0; i += PACKAGE_CHUNK, chunk++) {
            const part = data.subarray(i, i + PACKAGE_CHUNK);
            batch.push({ path, chunk, data: part });
            batchBytes += part.byteLength;
            if (batchBytes >= STAGE_BATCH_BYTES) await flush();
          }
        }
        let actual: string;
        try {
          actual = await packageDigestOfHashes(hashes);
        } catch (e) {
          throw new RootstockError("E_PACKAGE_INVALID", (e as Error).message);
        }
        if (actual !== digest) throw new RootstockError("E_PACKAGE_INVALID", "the digest does not match the package's files", { expected: digest, actual });
        const paths = new Set(hashes.map(([path]) => path));
        const manifest = parseManifest(manifestFile ? new Map([[MANIFEST_FILE, manifestFile]]) : new Map());
        if (appId !== undefined) checkOwner(manifest, appId);
        const main = manifest.main ?? DEFAULT_MAIN;
        if (!paths.has(main)) throw new RootstockError("E_PACKAGE_INVALID", "the entry module " + main + " is not in the package");
        const declared = manifest.provenance?.source?.digest;
        const source = await sourceDigestOfHashes(hashes);
        if (declared && source && declared !== source) throw new RootstockError("E_PACKAGE_INVALID", "provenance.source.digest does not match the files under " + SOURCE_DIR, { expected: declared, actual: source });
        for (const [binding, dir] of sqlBindings(manifest)) {
          try {
            listMigrations(paths, dir);
          } catch (e) {
            throw new RootstockError("E_PACKAGE_INVALID", (e as Error).message, { binding });
          }
        }
        await flush();
        const stored = (await reg.commitPackage(upload, digest, manifest, size)) as StoredPackage;
        return Response.json(describePackage(stored), { status: 201 });
      } catch (e) {
        await reg.abortPackage(upload).catch(() => {});
        throw e;
      }
    });
  }

  /**
   * The tenant takes a package of the catalog for an app (PUT /packages/catalog:{digest}, or a deployment of
   * "catalog:{digest}"): its registry records the package, and the files stay in the catalog. A digest the tenant
   * has already is used as it is; any other is looked up in the catalog only, never in another tenant's registry.
   */
  async function take(tenantId: string, appId: string, digest: string): Promise<{ pkg: StoredPackage; created: boolean }> {
    if (!DIGEST_PATTERN.test(digest)) throw new RootstockError("E_REQUEST_INVALID", "a catalog package is named catalog:<digest>, 64 lowercase hex digits");
    const reg = registry(tenantId);
    const existing = (await reg.hasPackage(digest)) as StoredPackage | null;
    if (existing) {
      checkOwner(existing.manifest, appId, true);
      return { pkg: existing, created: false };
    }
    const listed = (await catalog().hasPackage(digest)) as StoredPackage | null;
    if (!listed) throw new RootstockError("E_NOT_FOUND", "no package with this digest in the catalog", { digest });
    checkOwner(listed.manifest, appId, true);
    return { pkg: (await reg.takePackage(listed)) as StoredPackage, created: true };
  }

  /** A deployment's digest: "catalog:<digest>" takes the package from the catalog first. */
  async function resolveDigest(tenantId: string, appId: string, digest: string): Promise<string> {
    return digest.startsWith(CATALOG_PREFIX) ? (await take(tenantId, appId, digest.slice(CATALOG_PREFIX.length))).pkg.digest : digest;
  }

  /**
   * Deploy a stored package to an app: infra preflight (limits, required secrets), begin
   * (E_CONFLICT while another deployment or a canary runs), apply each SQL binding's pending
   * migrations, the smoke check (not for rollbacks), then switch the pointer by compare-and-swap,
   * or start the canary. A failure before the switch leaves the active deployment as it was.
   */
  async function deploy(
    tenantId: string,
    appId: string,
    digest: string,
    options: {
      expectedActive?: string | null;
      migrate: boolean;
      dryRunFirst?: boolean;
      check: boolean;
      canary?: Required<CanaryOptions>;
      restore?: { before: string; time: number; points: RestorePoint[] };
      grant?: { input: AppGrantInput; ifMatch: number | undefined };
      requireGrant?: boolean;
    },
  ): Promise<Deployment> {
    const reg = registry(tenantId);
    const pkg = (await reg.hasPackage(digest)) as StoredPackage | null;
    if (!pkg) throw new RootstockError("E_NOT_FOUND", "no package with this digest; upload it first with PUT /v1/apps/{appId}/packages/{digest}", { digest });
    checkOwner(pkg.manifest, appId, true);
    const all = await migrationsOf((prefixes) => filesOf(tenantId, pkg.digest, prefixes), pkg);
    const version = Math.max(0, ...all.map((m) => m.schemaVersion));
    const migrations = options.migrate ? all : [];

    await deps.infra.preflight(tenantId, appId, pkg.manifest);
    // A grant decided with the deployment: refused now, before any migration, when it cannot be written or would not be enough.
    const decided = options.grant || options.requireGrant ? await grantCheck(tenantId, appId, pkg.manifest, options.grant, options.requireGrant === true) : undefined;
    if (options.dryRunFirst) {
      for (const m of migrations) await deps.infra.migrate(tenantId, appId, m.binding, m.files, { dryRun: true });
    }
    const deployment = unwrap(
      (await reg.begin({ appId, digest, version: pkg.manifest.version, schemaVersion: version, expectedActive: options.expectedActive, ...(options.restore ? { restoredBefore: options.restore.before } : {}) })) as Result<Deployment>,
    );
    try {
      if (options.restore) {
        await deps.infra.restore(tenantId, appId, options.restore.points);
        await reg.markRestored(appId, options.restore.time);
      } else {
        await bookmark(reg, tenantId, appId, deployment.id);
      }
      for (const m of migrations) await deps.infra.migrate(tenantId, appId, m.binding, m.files);
    } catch (e) {
      const error = e instanceof RootstockError ? e : new RootstockError("E_MIGRATION_FAILED", (e as Error).message);
      await reg.fail(appId, deployment.id, { code: error.code, message: error.message });
      throw error;
    }
    await reg.migrated(appId, deployment.id);
    let check: DeploymentCheck | undefined;
    if (options.check) {
      check = await smoke(tenantId, deployment, pkg.manifest);
      if (check.result === "failed") {
        const error = new RootstockError("E_DEPLOY_CHECK_FAILED", "the new deployment failed its smoke check" + (check.error ? ": " + check.error : ""), {
          deployment: deployment.id,
          status: check.status,
          ...(check.error ? { cause: check.error } : {}),
        });
        await reg.fail(appId, deployment.id, { code: error.code, message: error.message, detail: error.detail! }, check);
        throw error;
      }
    }
    // Then again, right before the switch: write the grant, or find that the grant still lacks something.
    let written: AppGrant | undefined;
    if (decided) {
      try {
        written = await grantSwitch(tenantId, appId, pkg.manifest, options.grant, options.requireGrant === true);
      } catch (e) {
        const error = e instanceof RootstockError ? e : new RootstockError("E_INTERNAL", (e as Error).message);
        await reg.fail(appId, deployment.id, { code: error.code, message: error.message, ...(error.detail ? { detail: error.detail } : {}) }, check);
        throw error;
      }
    }
    const withGrant = (d: Deployment): Deployment => (written ? { ...d, grantRevision: written.revision } : d);
    const switched = options.canary
      ? ((await reg.startCanary(tenantId, appId, deployment.id, options.canary, check!)) as Result<Deployment>)
      : ((await reg.activate(appId, deployment.id, check)) as Result<Deployment>);
    if (!switched.ok && written) await deps.grants!.restore(tenantId, appId, decided!.previous, written);
    if (options.canary) return withGrant(unwrap(switched));
    const activated = unwrap(switched);
    pointers.delete(tenantId + "/" + appId);
    await activateInfra(tenantId, appId, deployment.id, pkg.manifest);
    return withGrant(activated);
  }

  /**
   * Before a deployment's migrations: the grant it is to write can be written (its ifMatch is the
   * current revision), and with requireGrant, the grant it will have covers what the package asks for.
   */
  async function grantCheck(tenantId: string, appId: string, manifest: RootstockManifest, grant: { input: AppGrantInput; ifMatch: number | undefined } | undefined, require: boolean): Promise<{ previous: AppGrant | undefined }> {
    const grants = deps.grants;
    if (!grants) throw new RootstockError("E_UNSUPPORTED", "this platform cannot decide grants with a deployment");
    const previous = await grants.get(tenantId, appId);
    if (grant && (previous ? grant.ifMatch !== previous.revision : grant.ifMatch !== undefined && grant.ifMatch !== 0)) {
      throw new RootstockError("E_CONFLICT", "the grant changed; send grant.ifMatch with its current revision", previous ? { revision: previous.revision } : {});
    }
    if (require) await requireCovered(grants, appId, manifest, grant ? { ...grant.input, tenantId, appId, grantId: "", revision: 0 } : previous);
    return { previous };
  }

  /** Right before the switch: write the grant (and give other isolates time to see it), or check it once more. */
  async function grantSwitch(tenantId: string, appId: string, manifest: RootstockManifest, grant: { input: AppGrantInput; ifMatch: number | undefined } | undefined, require: boolean, wait = true): Promise<AppGrant | undefined> {
    const grants = deps.grants!;
    if (!grant) {
      await requireCovered(grants, appId, manifest, await grants.get(tenantId, appId));
      return undefined;
    }
    if (require) await requireCovered(grants, appId, manifest, { ...grant.input, tenantId, appId, grantId: "", revision: 0 });
    const written = await grants.put(tenantId, appId, grant.input, grant.ifMatch);
    if (wait) await propagated();
    return written;
  }

  /** Isolates keep reading grants for up to their cache window: a new deployment takes traffic after that. */
  async function propagated(): Promise<void> {
    const ms = deps.grants?.propagationMs ?? 0;
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  }

  async function requireCovered(grants: NonNullable<ControlDeps["grants"]>, appId: string, manifest: RootstockManifest, grant: AppGrant | undefined): Promise<void> {
    const { missing } = await grants.requests({ ...manifest, id: appId }, grant);
    const lacks = missing.app.length + missing.delegate.length + missing.egress.length + missing.public.length > 0 || missing.offline;
    if (lacks) throw new RootstockError("E_SCOPE_NOT_GRANTED", "the grant lacks what the package asks for; grant it first, or deploy with grant", { missing });
  }

  /** The manifest of a stored package of the app or of one of its drafts. */
  async function packageManifest(tenantId: string, appId: string, digest: string): Promise<RootstockManifest | undefined> {
    const pkg = (await registry(tenantId).hasPackage(digest)) as StoredPackage | null;
    return pkg && (pkg.manifest.id === appId || draftBase(pkg.manifest.id) === appId) ? pkg.manifest : undefined;
  }

  /**
   * Deploy several apps together: every package's preflight, then one deployment per app begun in
   * one transaction (E_CONFLICT for all when one app may not begin), each app's migrations and smoke
   * check, and the switch of every pointer in one transaction. Any failure fails the whole group and
   * switches nothing; migrations already applied stay (expand/contract, as for one app).
   */
  async function deployGroup(tenantId: string, items: GroupItem[], options: { migrate: boolean; check: boolean; rollbackOf?: string }): Promise<DeploymentGroup> {
    const reg = registry(tenantId);
    const tagged = (appId: string, e: unknown): RootstockError => {
      const error = e instanceof RootstockError ? e : new RootstockError("E_INTERNAL", (e as Error).message);
      return new RootstockError(error.code, appId + ": " + error.message, { ...error.detail, appId });
    };
    const prepared: (Omit<GroupItem, "digest"> & { pkg: StoredPackage; migrations: Awaited<ReturnType<typeof migrationsOf>>; schemaVersion: number; previous?: AppGrant })[] = [];
    for (const item of items) {
      try {
        const pkg = (await reg.hasPackage(await resolveDigest(tenantId, item.appId, item.digest))) as StoredPackage | null;
        if (!pkg) throw new RootstockError("E_NOT_FOUND", "no package with this digest; upload it first with PUT /v1/apps/{appId}/packages/{digest}", { digest: item.digest });
        checkOwner(pkg.manifest, item.appId, true);
        const all = await migrationsOf((prefixes) => filesOf(tenantId, pkg.digest, prefixes), pkg);
        await deps.infra.preflight(tenantId, item.appId, pkg.manifest);
        // A grant decided with the group: refused now, before any migration, as for one deployment.
        const decided = item.grant || item.requireGrant ? await grantCheck(tenantId, item.appId, pkg.manifest, item.grant, item.requireGrant === true) : undefined;
        prepared.push({
          ...item,
          pkg,
          migrations: options.migrate ? all : [],
          schemaVersion: Math.max(0, ...all.map((m) => m.schemaVersion)),
          ...(decided?.previous ? { previous: decided.previous } : {}),
        });
      } catch (e) {
        throw tagged(item.appId, e);
      }
    }
    const group = unwrap(
      (await reg.beginGroup(
        prepared.map((p) => ({ appId: p.appId, digest: p.pkg.digest, version: p.pkg.manifest.version, schemaVersion: p.schemaVersion, ...(p.expectedActive !== undefined ? { expectedActive: p.expectedActive } : {}) })),
        options.rollbackOf,
      )) as Result<DeploymentGroup>,
    );
    const idOf = (appId: string) => group.items.find((i) => i.appId === appId)!.deployment;
    const fail = async (appId: string, e: unknown, check?: DeploymentCheck): Promise<never> => {
      const error = e instanceof RootstockError ? e : new RootstockError("E_MIGRATION_FAILED", (e as Error).message);
      await reg.failGroup(group.id, { code: error.code, message: error.message, appId, ...(error.detail ? { detail: error.detail } : {}) }, check ? { deployment: idOf(appId), check } : undefined);
      throw new RootstockError(error.code, appId + ": " + error.message, { ...error.detail, group: group.id, appId });
    };
    for (const p of prepared) {
      try {
        await bookmark(reg, tenantId, p.appId, idOf(p.appId));
        for (const m of p.migrations) await deps.infra.migrate(tenantId, p.appId, m.binding, m.files);
      } catch (e) {
        await fail(p.appId, e);
      }
      await reg.migrated(p.appId, idOf(p.appId));
    }
    const checks: Record<string, DeploymentCheck> = {};
    if (options.check) {
      for (const p of prepared) {
        const deployment = ((await reg.deployment(p.appId, idOf(p.appId))) as Deployment | null)!;
        const check = await smoke(tenantId, deployment, p.pkg.manifest);
        if (check.result === "failed") {
          await fail(p.appId, new RootstockError("E_DEPLOY_CHECK_FAILED", "the new deployment failed its smoke check" + (check.error ? ": " + check.error : ""), { deployment: deployment.id, status: check.status, ...(check.error ? { cause: check.error } : {}) }), check);
        }
        checks[deployment.id] = check;
      }
    }
    // Right before the switch: every app's grant written (or checked once more), then one wait for all of them.
    const written = new Map<string, AppGrant>();
    const putBack = () => Promise.all(prepared.filter((p) => written.has(p.appId)).map((p) => deps.grants!.restore(tenantId, p.appId, p.previous, written.get(p.appId)!)));
    for (const p of prepared) {
      if (!p.grant && !p.requireGrant) continue;
      try {
        const w = await grantSwitch(tenantId, p.appId, p.pkg.manifest, p.grant, p.requireGrant === true, false);
        if (w) written.set(p.appId, w);
      } catch (e) {
        await putBack();
        await fail(p.appId, e);
      }
    }
    if (written.size > 0) await propagated();
    const switched = (await reg.activateGroup(group.id, checks)) as Result<DeploymentGroup>;
    if (!switched.ok) await putBack();
    const activated = unwrap(switched);
    for (const item of activated.items) {
      const w = written.get(item.appId);
      if (w) item.grantRevision = w.revision;
    }
    for (const p of prepared) pointers.delete(tenantId + "/" + p.appId);
    // Every app is active by now: configure each one's schedules and queues, and report the first that could not be.
    let infraError: unknown;
    for (const p of prepared) await activateInfra(tenantId, p.appId, idOf(p.appId), p.pkg.manifest).catch((e: unknown) => (infraError ??= tagged(p.appId, e)));
    if (infraError) throw infraError;
    return activated;
  }

  /** Every app of an active group back to the deployment it had before the group, as one new group: all switch, or none. */
  async function rollbackGroup(tenantId: string, id: string, body: DeploymentGroupRollbackRequest): Promise<DeploymentGroup> {
    const reg = registry(tenantId);
    const group = (await reg.group(id)) as DeploymentGroup | null;
    if (!group) throw new RootstockError("E_NOT_FOUND", "no such deployment group", { group: id });
    if (group.status !== "active") throw new RootstockError("E_CONFLICT", "only an active group can be rolled back", { group: id, status: group.status });
    const items: GroupItem[] = [];
    for (const item of group.items) {
      const current = await pointer(tenantId, item.appId, true);
      if (current?.deployment.id !== item.deployment) {
        throw new RootstockError("E_CONFLICT", item.appId + " was deployed again since the group; roll it back on its own", { appId: item.appId, active: current?.deployment.id ?? null });
      }
      const previous = (await reg.previous(item.appId, item.deployment)) as Deployment | null;
      if (!previous) throw new RootstockError("E_CONFLICT", item.appId + " had no deployment before the group to go back to", { appId: item.appId });
      const dbVersion = (await reg.schemaHighWater(item.appId)) as number;
      if (previous.schemaVersion < dbVersion && !body.allowSchemaMismatch) {
        throw new RootstockError("E_SCHEMA_MISMATCH", item.appId + ": the earlier package expects schema " + previous.schemaVersion + ", the database is at " + dbVersion, {
          appId: item.appId,
          target: previous.schemaVersion,
          database: dbVersion,
        });
      }
      items.push({ appId: item.appId, digest: previous.digest, expectedActive: item.deployment });
    }
    // As a rollback of one app: the schema stays, and the code that ran before is not checked again.
    return deployGroup(tenantId, items, { migrate: false, check: false, rollbackOf: id });
  }

  async function rollback(tenantId: string, appId: string, body: RollbackRequest): Promise<Deployment> {
    if (typeof body?.to !== "string") throw new RootstockError("E_REQUEST_INVALID", "rollback needs { to: <deployment id> }");
    const reg = registry(tenantId);
    const target = (await reg.deployment(appId, body.to)) as Deployment | null;
    if (!target) throw new RootstockError("E_NOT_FOUND", "no such deployment of this app", { deployment: body.to });
    if (target.status !== "superseded" && target.status !== "active") throw new RootstockError("E_CONFLICT", "only a deployment that was active can be rolled back to", { status: target.status });
    const current = await pointer(tenantId, appId, true);
    // Migrations only move forward, so the database is at the highest version any deployment reached.
    const dbVersion = (await reg.schemaHighWater(appId)) as number;
    if (target.schemaVersion < dbVersion && !body.allowSchemaMismatch) {
      throw new RootstockError("E_SCHEMA_MISMATCH", "the target expects schema " + target.schemaVersion + ", the database is at " + dbVersion, {
        target: target.schemaVersion,
        database: dbVersion,
      });
    }
    // The schema stays where it is: rollback switches code only.
    // Not checked either: the target ran before, and a rollback must not be held up.
    return deploy(tenantId, appId, target.digest, { expectedActive: current?.deployment.id ?? null, migrate: false, check: false });
  }

  /**
   * Before a deployment's migrations: remember where each SQL database and KV namespace of the
   * app was, so a restore can go back to it. Best effort: without bookmarks a restore asks the
   * platform for the point at the deployment's start time.
   */
  async function bookmark(reg: Registry, tenantId: string, appId: string, id: string): Promise<void> {
    try {
      const resources = (await reg.ownResources(appId)) as { type: "sql" | "kv" | "blob" | "queue"; binding: string }[];
      await reg.setBookmarks(id, await deps.infra.bookmarks(tenantId, appId, resources));
    } catch {
      // A deployment does not fail for want of a bookmark.
    }
  }

  /**
   * Bring the app back to how it was before a deployment: its SQL databases and KV namespaces to
   * the bookmarks taken when that deployment began, and its code to the deployment active then,
   * as a new deployment. Blobs, queues and secrets keep their current state.
   */
  async function restore(tenantId: string, appId: string, body: RestoreRequest): Promise<Deployment> {
    if (typeof body?.before !== "string") throw new RootstockError("E_REQUEST_INVALID", "restore needs { before: <deployment id> }");
    const reg = registry(tenantId);
    const target = (await reg.deployment(appId, body.before)) as Deployment | null;
    if (!target) throw new RootstockError("E_NOT_FOUND", "no such deployment of this app", { deployment: body.before });
    if (target.activatedAt === undefined) throw new RootstockError("E_CONFLICT", "only a deployment that was active can be restored before", { status: target.status });
    const previous = (await reg.previous(appId, target.id)) as Deployment | null;
    if (!previous) throw new RootstockError("E_CONFLICT", "no deployment was active before this one; uninstall and purge the app instead", { deployment: target.id });
    let points = (await reg.bookmarks(target.id)) as RestorePoint[];
    if (points.length === 0) {
      const resources = (await reg.ownResources(appId)) as { type: "sql" | "kv" | "blob" | "queue"; binding: string }[];
      points = await deps.infra.bookmarks(tenantId, appId, resources, target.createdAt);
    }
    const current = await pointer(tenantId, appId, true);
    const expectedActive = body.expectedActive !== undefined ? body.expectedActive : (current?.deployment.id ?? null);
    // Like a rollback, a restore goes back to code that ran before, so it is not smoke-checked again.
    return deploy(tenantId, appId, previous.digest, { expectedActive, migrate: false, check: false, restore: { before: target.id, time: target.createdAt, points } });
  }

  async function promote(tenantId: string, draftId: string, body: { expectedActive?: string | null }): Promise<Deployment> {
    const base = draftBase(draftId);
    if (!base) throw new RootstockError("E_REQUEST_INVALID", draftId + " is not a draft id (<appId>--draft-<n>)");
    const draft = await pointer(tenantId, draftId, true);
    if (!draft) throw new RootstockError("E_NO_DEPLOYMENT", "the draft has no active deployment to promote");
    return deploy(tenantId, base, draft.deployment.digest, { expectedActive: body?.expectedActive, migrate: true, dryRunFirst: true, check: true });
  }

  async function describe(tenantId: string, appId: string): Promise<AppDescription> {
    const p = await pointer(tenantId, appId, true);
    if (!p) throw new RootstockError("E_NO_DEPLOYMENT", "the app has no active deployment");
    const out: AppDescription = {
      appId,
      version: p.manifest.version,
      deployment: { id: p.deployment.id, digest: p.deployment.digest, schemaVersion: p.deployment.schemaVersion },
      scopes: p.manifest.auth?.scopes ?? {},
    };
    if (p.manifest.auth?.public?.length) out.public = p.manifest.auth.public;
    if (p.manifest.provenance) out.provenance = p.manifest.provenance;
    const exports = Object.entries(p.manifest.resources ?? {}).flatMap(([b, r]) => (r.type === "sql" && r.exports?.length ? [[b, r.exports] as const] : []));
    if (exports.length > 0) out.exports = Object.fromEntries(exports);
    const files = await filesOf(tenantId, p.deployment.digest, Object.values(API_FILES));
    const text = (path: string) => (files[path] ? new TextDecoder().decode(files[path]) : undefined);
    const openapi = text(API_FILES.openapi);
    const markdown = text(API_FILES.markdown);
    if (openapi !== undefined) {
      try {
        out.api = { format: "openapi", document: JSON.parse(openapi) as Record<string, unknown> };
      } catch {
        // An unreadable document is left out rather than failing describe.
      }
    } else if (markdown !== undefined) out.api = { format: "markdown", text: markdown };
    return out;
  }

  async function purgeUser(tenantId: string, userId: string, only?: string[]): Promise<UserPurgeResult> {
    const installed = (await registry(tenantId).installed()) as string[];
    const apps = only ?? installed;
    const results: UserPurgeResult["apps"] = new Array(apps.length);
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < apps.length; i = next++) {
        const appId = apps[i]!;
        if (!installed.includes(appId)) {
          results[i] = { appId, status: "failed", error: "the app has no active deployment" };
          continue;
        }
        const outcome = await deps.infra.purgeUser(tenantId, appId, userId).catch((e: unknown) => ({ status: 0, error: e instanceof Error ? e.message : String(e) }));
        if (outcome.status >= 200 && outcome.status < 300) results[i] = { appId, status: "purged" };
        else if (outcome.status === 404) results[i] = { appId, status: "unsupported" };
        else results[i] = { appId, status: "failed", error: outcome.error ?? "status " + outcome.status };
      }
    };
    await Promise.all(Array.from({ length: Math.min(PURGE_USER_CONCURRENCY, apps.length) }, worker));
    return { userId, apps: results };
  }

  async function handle(request: Request, url: URL, tenantId: string): Promise<Response | undefined> {
    const u = /^\/v1\/users\/([^/]+)\/purge$/.exec(url.pathname);
    if (u) {
      if (request.method !== "POST") return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: "POST" } });
      const userId = safeDecode(u[1]!) ?? "";
      if (userId === "" || userId.length > 256) throw new RootstockError("E_REQUEST_INVALID", "a user id has 1–256 characters");
      const body = await json<{ apps?: unknown }>(request, true);
      if (body.apps !== undefined && (!Array.isArray(body.apps) || !body.apps.every((a) => typeof a === "string" && isAppId(a)))) {
        throw new RootstockError("E_REQUEST_INVALID", "apps must be a list of app ids");
      }
      return Response.json(await purgeUser(tenantId, userId, body.apps as string[] | undefined));
    }
    const g = /^\/v1\/deployment-groups(?:\/([^/]+)(\/rollback)?)?$/.exec(url.pathname);
    if (g) return groupRoute(request, url, tenantId, g[1] === undefined ? undefined : (safeDecode(g[1]) ?? ""), g[2] !== undefined);
    const m = /^\/v1\/apps\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!m) return undefined;
    const appId = safeDecode(m[1]!) ?? "";
    const rest = m[2] ?? "";
    const method = request.method;
    const route = (path: string | RegExp, verb: string) => method === verb && (typeof path === "string" ? rest === path : path.test(rest));
    const known = rest === "" || rest === "/data" || rest === "/import" || rest.startsWith("/import/") || rest === "/deployments" || rest === "/rollback" || rest === "/restore" || rest === "/promote" || rest === "/describe" || rest === "/suspension" || rest === "/rate-limits" || rest === "/canary" || rest.startsWith("/packages/");
    if (!known) return undefined;
    if (!isAppId(appId)) throw new RootstockError("E_REQUEST_INVALID", "not a valid app id: " + appId);

    if (route(/^\/packages\/[^/]+$/, "PUT")) {
      const which = safeDecode(rest.slice("/packages/".length)) ?? "";
      if (!which.startsWith(CATALOG_PREFIX)) return upload(request, registry(tenantId), which, appId);
      const { pkg, created } = await take(tenantId, appId, which.slice(CATALOG_PREFIX.length));
      return Response.json(describePackage(pkg), { status: created ? 201 : 200 });
    }
    if (route(/^\/packages\/[^/]+$/, "GET")) return download(tenantId, appId, rest.slice("/packages/".length));
    if (route(/^\/packages\/[^/]+\/source$/, "GET")) return download(tenantId, appId, rest.slice("/packages/".length, -"/source".length), true);
    if (route("/deployments", "POST")) {
      const body = await json<DeployRequest>(request);
      if (typeof body.digest !== "string") throw new RootstockError("E_REQUEST_INVALID", "a deployment needs { digest }");
      const canary = body.canary === undefined ? undefined : canaryOptions(body.canary);
      if (body.requireGrant !== undefined && typeof body.requireGrant !== "boolean") throw new RootstockError("E_REQUEST_INVALID", "requireGrant must be a boolean");
      const grant = body.grant === undefined ? undefined : deployGrant(body.grant);
      return Response.json(
        await deploy(tenantId, appId, await resolveDigest(tenantId, appId, body.digest), { expectedActive: body.expectedActive, migrate: true, check: true, ...(canary ? { canary } : {}), ...(grant ? { grant } : {}), ...(body.requireGrant ? { requireGrant: true } : {}) }),
        { status: 201 },
      );
    }
    if (route("/canary", "POST")) return Response.json(await decideCanary(tenantId, appId, await json<CanaryRequest>(request)));
    if (route("/deployments", "GET")) {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "50") || 50));
      return Response.json(await registry(tenantId).deployments(appId, limit));
    }
    if (route("/rollback", "POST")) return Response.json(await rollback(tenantId, appId, await json<RollbackRequest>(request)), { status: 201 });
    if (route("/restore", "POST")) return Response.json(await restore(tenantId, appId, await json<RestoreRequest>(request)), { status: 201 });
    if (route("/promote", "POST")) return Response.json(await promote(tenantId, appId, await json<{ expectedActive?: string | null }>(request, true)), { status: 201 });
    if (route("/describe", "GET")) return Response.json(await describe(tenantId, appId));
    if (route("/suspension", "GET")) return Response.json((await registry(tenantId).suspension(appId, breaker())) as AppSuspension);
    if (route("/suspension", "DELETE")) {
      await registry(tenantId).resume(appId);
      pointers.delete(tenantId + "/" + appId);
      return new Response(null, { status: 204 });
    }
    if (route("/rate-limits", "GET")) {
      const stored = (await registry(tenantId).rateLimitSettings(appId)) as StoredAppRateLimits | null;
      if (!stored) throw new RootstockError("E_NOT_FOUND", "the app was never deployed", { appId });
      return Response.json(describeAppLimits(env, appId, stored));
    }
    if (route("/rate-limits", "PUT")) return setRateLimits(tenantId, appId, "overrides", parseAppLimitSettings(await json(request)));
    if (route("/rate-limits", "DELETE")) return setRateLimits(tenantId, appId, "overrides", null);
    if (rest === "/import" || rest.startsWith("/import/")) return importRoute(request, url, tenantId, appId, rest);
    if (route("/data", "GET")) return Response.json(unwrap((await registry(tenantId).dataStatus(appId)) as Result<AppDataStatus>));
    if (route("/data", "DELETE")) {
      const purged = unwrap((await registry(tenantId).purgeData(appId, tenantId)) as Result<AppDataPurge>);
      pointers.delete(tenantId + "/" + appId);
      return Response.json(purged);
    }
    if (route("", "DELETE")) {
      const known = (await registry(tenantId).uninstall(appId, tenantId, purgeTime(env, Date.now()))) as boolean;
      pointers.delete(tenantId + "/" + appId);
      if (!known) throw new RootstockError("E_NOT_FOUND", "no such app", { appId });
      await deps.infra.uninstall(tenantId, appId);
      return new Response(null, { status: 204 });
    }
    if (rest === "") return undefined; // other methods on the app itself belong to other modules
    return Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: allowFor(rest) } });
  }

  /** /v1/deployment-groups[/{id}[/rollback]] */
  async function groupRoute(request: Request, url: URL, tenantId: string, id: string | undefined, rollback: boolean): Promise<Response> {
    const method = request.method;
    const notAllowed = (allow: string) => Response.json({ error: { code: "E_NOT_FOUND", message: "method not allowed" } }, { status: 405, headers: { Allow: allow } });
    if (id === undefined) {
      if (method === "POST") {
        const items = groupItems(await json(request)).map(({ grant, ...item }) => ({ ...item, ...(grant !== undefined ? { grant: deployGrant(grant) } : {}) }));
        return Response.json(await deployGroup(tenantId, items, { migrate: true, check: true }), { status: 201 });
      }
      if (method === "GET") {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "50") || 50));
        return Response.json(await registry(tenantId).groups(limit));
      }
      return notAllowed("GET, POST");
    }
    if (rollback) {
      if (method !== "POST") return notAllowed("POST");
      const body = await json<DeploymentGroupRollbackRequest>(request, true);
      if (body.allowSchemaMismatch !== undefined && typeof body.allowSchemaMismatch !== "boolean") throw new RootstockError("E_REQUEST_INVALID", "allowSchemaMismatch must be a boolean");
      return Response.json(await rollbackGroup(tenantId, id, body), { status: 201 });
    }
    if (method !== "GET") return notAllowed("GET");
    const group = (await registry(tenantId).group(id)) as DeploymentGroup | null;
    if (!group) throw new RootstockError("E_NOT_FOUND", "no such deployment group", { group: id });
    return Response.json(group);
  }

  /**
   * GET /packages/{digest|active}: the package as a .rootstock ZIP; Rootstock-Package-Digest names it. With source,
   * GET /packages/{digest|active}/source: only the files under source/, as a ZIP of paths relative to it.
   */
  async function download(tenantId: string, appId: string, which: string, source = false): Promise<Response> {
    let digest = which;
    if (which === "active") {
      const p = await pointer(tenantId, appId, true);
      if (!p) throw new RootstockError("E_NO_DEPLOYMENT", "the app has no active deployment");
      digest = p.deployment.digest;
    } else if (!DIGEST_PATTERN.test(which)) throw new RootstockError("E_REQUEST_INVALID", "a package is named by its digest (64 lowercase hex digits) or \"active\"");
    const reg = registry(tenantId);
    const pkg = (await reg.hasPackage(digest)) as StoredPackage | null;
    // Another app's package is as absent as one never uploaded.
    if (!pkg || (pkg.manifest.id !== appId && draftBase(pkg.manifest.id) !== appId)) throw new RootstockError("E_NOT_FOUND", "no package with this digest for this app", { digest });
    const files = await filesOf(tenantId, digest, source ? [SOURCE_DIR] : undefined);
    if (source) {
      const names = Object.keys(files).sort();
      if (!names.length) throw new RootstockError("E_NOT_FOUND", "the package has no files under " + SOURCE_DIR, { digest });
      const hashes = await Promise.all(names.map(async (name) => [name, await sha256Hex(files[name]!)] as const));
      async function* sourceEntries(): AsyncIterable<ZipEntry> {
        for (const name of names) yield { name: name.slice(SOURCE_DIR.length), data: files[name]! };
      }
      return new Response(zipStream(sourceEntries(), new Date(pkg.createdAt)), {
        headers: {
          "content-type": "application/zip",
          "content-disposition": `attachment; filename="${appId}-${pkg.manifest.version}-source.zip"`,
          [PACKAGE_DIGEST_HEADER]: digest,
          [SOURCE_DIGEST_HEADER]: (await sourceDigestOfHashes(hashes))!,
        },
      });
    }
    return packageZip(pkg, files, appId);
  }

  async function exists(tenantId: string, appId: string): Promise<boolean> {
    return (await registry(tenantId).known(appId)) as boolean;
  }

  /** The import endpoints (infra/import.ts): begin, one file of the export per request, finish. */
  async function importRoute(request: Request, url: URL, tenantId: string, appId: string, rest: string): Promise<Response> {
    const reg = registry(tenantId);
    const method = request.method;
    if (rest === "/import" && method === "POST") {
      const resources = parseDataExport(await json<unknown>(request));
      const started = unwrap((await reg.beginImport(appId, tenantId, resources.map(({ type, binding }) => ({ type, binding })))) as Result<{ type: string; binding: string }[]>);
      for (const r of resources) if (r.type === "sql" && r.migrations) await deps.infra.setMigrations(tenantId, appId, r.binding, r.migrations);
      pointers.delete(tenantId + "/" + appId);
      return Response.json({ appId, resources: started });
    }
    if (rest === "/import/finish" && method === "POST") {
      unwrap((await reg.finishImport(appId)) as Result<void>);
      return Response.json({ appId, finished: true });
    }
    const m = /^\/import\/(sql|kv|blob)\/([^/]+)$/.exec(rest);
    const type = m?.[1] as "sql" | "kv" | "blob" | undefined;
    const binding = m ? safeDecode(m[2]!) : undefined;
    if (!type || !binding || method !== (type === "blob" ? "PUT" : "POST")) {
      return Response.json({ error: { code: "E_NOT_FOUND", message: "no such import endpoint: " + method + " " + url.pathname } }, { status: 404 });
    }
    const allowed = unwrap((await reg.touchImport(appId)) as Result<{ type: string; binding: string }[]>);
    if (!allowed.some((r) => r.type === type && r.binding === binding)) {
      throw new RootstockError("E_REQUEST_INVALID", "the import did not declare " + type + " " + binding, { type, binding });
    }
    const body = request.body ?? new Response("").body!;
    if (type === "sql") return Response.json(await deps.infra.importSql(tenantId, appId, binding, body));
    if (type === "kv") return Response.json(await deps.infra.importKv(tenantId, appId, binding, body));
    const key = url.searchParams.get("key");
    if (!key) throw new RootstockError("E_REQUEST_INVALID", "a blob import needs ?key=");
    // The object's size: ?size= (a streamed body has no Content-Length), else Content-Length.
    const length = url.searchParams.get("size") ?? request.headers.get("content-length");
    const size = length !== null && /^\d+$/.test(length) ? Number(length) : undefined;
    const contentType = url.searchParams.get("contentType") ?? undefined;
    let meta: Record<string, string> | undefined;
    const rawMeta = url.searchParams.get("meta");
    if (rawMeta) {
      try {
        meta = JSON.parse(rawMeta) as Record<string, string>;
      } catch {
        throw new RootstockError("E_REQUEST_INVALID", "meta must be a JSON object of strings");
      }
      if (typeof meta !== "object" || meta === null || Array.isArray(meta) || !Object.values(meta).every((v) => typeof v === "string")) {
        throw new RootstockError("E_REQUEST_INVALID", "meta must be a JSON object of strings");
      }
    }
    return Response.json(
      await deps.infra.importBlob(tenantId, appId, binding, key, body, { ...(size !== undefined ? { size } : {}), ...(contentType ? { contentType } : {}), ...(meta ? { meta } : {}) }),
    );
  }

  async function appIds(tenantId: string): Promise<string[]> {
    return (await registry(tenantId).appIds()) as string[];
  }

  async function deleteTenant(tenantId: string): Promise<void> {
    await registry(tenantId).deleteTenant(tenantId);
    for (const key of pointers.keys()) if (key.startsWith(tenantId + "/")) pointers.delete(key);
  }

  /** DeployRequest.grant: a grant as PUT /grant takes it, with its ifMatch. */
  function deployGrant(body: unknown): { input: AppGrantInput; ifMatch: number | undefined } {
    if (!deps.grants) throw new RootstockError("E_UNSUPPORTED", "this platform cannot decide grants with a deployment");
    const { ifMatch, ...rest } = (body ?? {}) as { ifMatch?: unknown };
    if (ifMatch !== undefined && !(typeof ifMatch === "number" && Number.isInteger(ifMatch) && ifMatch >= 0)) throw new RootstockError("E_REQUEST_INVALID", "grant.ifMatch must be the grant's revision");
    return { input: deps.grants.parse(rest), ifMatch: ifMatch as number | undefined };
  }

  return { active, strike, probe, probeDone, canaryOutcome, handle, handleOperator, exists, appIds, deleteTenant, placeTenant, knowLocation, packageManifest };
}

/** DeploymentGroupRequest.items: 1 to MAX_GROUP_APPS apps, each once, each with a digest. */
const GROUP_ITEM_FIELDS = new Set(["appId", "digest", "expectedActive", "grant", "requireGrant"]);

/** A deployment group's item as control runs it: its grant already checked as DeployRequest.grant is. */
type GroupItem = Omit<DeploymentGroupItemRequest, "grant"> & { grant?: { input: AppGrantInput; ifMatch: number | undefined } };

function groupItems(body: unknown): (Omit<DeploymentGroupItemRequest, "grant"> & { grant?: unknown })[] {
  const b = body as { items?: unknown } | null;
  if (!b || typeof b !== "object" || !Array.isArray(b.items) || b.items.length === 0 || b.items.length > MAX_GROUP_APPS) {
    throw new RootstockError("E_REQUEST_INVALID", "a deployment group needs { items: [{ appId, digest, expectedActive? }] }, 1 to " + MAX_GROUP_APPS + " apps");
  }
  const seen = new Set<string>();
  return b.items.map((raw, i) => {
    const item = raw as Partial<DeploymentGroupItemRequest> & Record<string, unknown>;
    const bad = (what: string) => new RootstockError("E_REQUEST_INVALID", "items[" + i + "]: " + what, { index: i });
    if (!item || typeof item !== "object") throw bad("must be { appId, digest, expectedActive?, grant?, requireGrant? }");
    for (const k of Object.keys(item)) if (!GROUP_ITEM_FIELDS.has(k)) throw bad(k + " is not a field of a group's item (a group has no canary)");
    if (typeof item.appId !== "string" || !isAppId(item.appId)) throw bad("appId must be an app id");
    if (seen.has(item.appId)) throw bad(item.appId + " is in the group twice");
    seen.add(item.appId);
    if (typeof item.digest !== "string" || !DIGEST_PATTERN.test(item.digest.startsWith(CATALOG_PREFIX) ? item.digest.slice(CATALOG_PREFIX.length) : item.digest)) throw bad("digest must be a package digest, or catalog:<digest>");
    if (item.expectedActive !== undefined && item.expectedActive !== null && typeof item.expectedActive !== "string") throw bad("expectedActive must be a deployment id or null");
    if (item.requireGrant !== undefined && typeof item.requireGrant !== "boolean") throw bad("requireGrant must be a boolean");
    return {
      appId: item.appId,
      digest: item.digest,
      ...(item.expectedActive !== undefined ? { expectedActive: item.expectedActive } : {}),
      ...(item.grant !== undefined ? { grant: item.grant as unknown } : {}),
      ...(item.requireGrant ? { requireGrant: true } : {}),
    };
  });
}

/** DeployRequest.canary with its defaults; E_REQUEST_INVALID when out of bounds. */
export function canaryOptions(input: CanaryOptions): Required<CanaryOptions> {
  if (!input || typeof input !== "object") throw new RootstockError("E_REQUEST_INVALID", "canary must be { percent, requests?, maxErrorRate?, durationMinutes? }");
  if ("minutes" in input) throw new RootstockError("E_REQUEST_INVALID", "canary.minutes is now canary.durationMinutes");
  const out = { percent: input.percent, requests: input.requests ?? CANARY.requests, maxErrorRate: input.maxErrorRate ?? CANARY.maxErrorRate, durationMinutes: input.durationMinutes ?? CANARY.minutes };
  const bad = (field: string, rule: string) => new RootstockError("E_REQUEST_INVALID", "canary." + field + " must be " + rule, { [field]: (input as unknown as Record<string, unknown>)[field] });
  if (typeof out.percent !== "number" || !(out.percent >= 1 && out.percent <= 99)) throw bad("percent", "a number from 1 to 99");
  if (!Number.isInteger(out.requests) || out.requests < 1 || out.requests > CANARY.maxRequests) throw bad("requests", "an integer from 1 to " + CANARY.maxRequests);
  if (typeof out.maxErrorRate !== "number" || !(out.maxErrorRate >= 0 && out.maxErrorRate <= 1)) throw bad("maxErrorRate", "a number from 0 to 1");
  if (typeof out.durationMinutes !== "number" || !(out.durationMinutes > 0 && out.durationMinutes <= CANARY.maxMinutes)) throw bad("durationMinutes", "a number above 0 and at most " + CANARY.maxMinutes);
  return out;
}

/** The body of POST /import: rootstock-export.json of an export (DataExport). */
function parseDataExport(body: unknown): DataExport["resources"] {
  const e = body as Partial<DataExport> | null;
  if (!e || typeof e !== "object" || e.format !== 1 || !Array.isArray(e.resources)) {
    throw new RootstockError("E_REQUEST_INVALID", "the body must be rootstock-export.json of an export (format 1)");
  }
  const seen = new Set<string>();
  return e.resources.map((r, i) => {
    const issue = (what: string) => new RootstockError("E_REQUEST_INVALID", "resources[" + i + "]: " + what, { index: i });
    if (!r || typeof r.binding !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(r.binding)) throw issue("binding must be a binding name");
    if (r.type !== "sql" && r.type !== "kv" && r.type !== "blob" && r.type !== "queue") throw issue("type must be sql, kv, blob or queue");
    if (seen.has(r.type + ":" + r.binding)) throw issue(r.binding + " appears twice");
    seen.add(r.type + ":" + r.binding);
    if (r.migrations !== undefined) {
      if (r.type !== "sql" || !Array.isArray(r.migrations)) throw issue("only SQL resources list migrations");
      for (const m of r.migrations) {
        if (!m || typeof m.name !== "string" || typeof m.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.sha256) || typeof m.appliedAt !== "number") throw issue("migrations must be { name, sha256, appliedAt }");
      }
    }
    return { binding: r.binding, type: r.type, ...(r.migrations ? { migrations: r.migrations.map((m) => ({ name: m.name, sha256: m.sha256, appliedAt: m.appliedAt })) } : {}) };
  });
}

function allowFor(rest: string): string {
  if (rest.startsWith("/packages/")) return rest.endsWith("/source") ? "GET" : "GET, PUT";
  if (rest === "/data") return "GET, DELETE";
  if (rest === "/deployments") return "GET, POST";
  if (rest === "/describe") return "GET";
  if (rest === "/suspension") return "GET, DELETE";
  if (rest === "/rate-limits") return "GET, PUT, DELETE";
  return "POST";
}

async function json<T>(request: Request, optional = false): Promise<T> {
  const text = new TextDecoder().decode(await readLimited(request, 1 << 20));
  if (!text && optional) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new RootstockError("E_REQUEST_INVALID", "the request body must be JSON");
  }
}

function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.value;
  throw new RootstockError(result.error.code, result.error.message, result.error.detail);
}

function parseManifest(files: Map<string, Uint8Array>): RootstockManifest {
  const raw = files.get(MANIFEST_FILE);
  if (!raw) throw new RootstockError("E_PACKAGE_INVALID", MANIFEST_FILE + " is missing from the package");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new RootstockError("E_MANIFEST_INVALID", MANIFEST_FILE + " is not JSON");
  }
  const result = validateManifest(value);
  if (!result.ok) throw new RootstockError("E_MANIFEST_INVALID", MANIFEST_FILE + " has errors", { issues: result.issues });
  return result.manifest;
}

/** A package belongs to the app its manifest names; promote also deploys a draft's package to its app. */
function checkOwner(manifest: RootstockManifest, appId: string, allowDraft = false): void {
  if (manifest.id === appId) return;
  if (allowDraft && draftBase(manifest.id) === appId) return;
  throw new RootstockError("E_PACKAGE_INVALID", "the package is for " + manifest.id + ", not " + appId, { id: manifest.id, appId });
}

function sqlBindings(manifest: RootstockManifest): [binding: string, dir: string][] {
  return Object.entries(manifest.resources ?? {}).flatMap(([name, r]) => (r.type === "sql" && r.readFrom === undefined ? [[name, r.migrations ?? DEFAULT_MIGRATIONS] as [string, string]] : []));
}

async function migrationsOf(read: (prefixes: string[]) => Promise<Record<string, Uint8Array>>, pkg: StoredPackage) {
  const bindings = sqlBindings(pkg.manifest);
  if (!bindings.length) return [];
  const files = await read(bindings.map(([, dir]) => (dir.endsWith("/") ? dir : dir + "/")));
  return bindings.map(([binding, dir]) => {
    const list = listMigrations(Object.keys(files), dir);
    return {
      binding,
      schemaVersion: schemaVersion(list),
      files: list.map((m) => ({ name: m.path.slice(m.path.lastIndexOf("/") + 1), sql: new TextDecoder().decode(files[m.path]) })),
    };
  });
}

/** Loader modules: JavaScript as text, JSON as a parsed value, WebAssembly as bytes. */
function toModules(files: Record<string, Uint8Array>, manifest: RootstockManifest): { modules: ActiveApp["modules"]; mainModule: string } {
  const modules: ActiveApp["modules"] = {};
  const decoder = new TextDecoder();
  for (const [path, data] of Object.entries(files)) {
    if (path === MANIFEST_FILE || path.startsWith(SOURCE_DIR) || !MODULE_PATTERN.test(path)) continue;
    if (path.endsWith(".wasm")) modules[path] = { wasm: data.slice().buffer };
    else if (path.endsWith(".json")) {
      try {
        modules[path] = { json: JSON.parse(decoder.decode(data)) as unknown };
      } catch {
        // Checked at upload; a package stored before that check simply lacks the module.
      }
    } else modules[path] = decoder.decode(data);
  }
  return { modules, mainModule: manifest.main ?? DEFAULT_MAIN };
}

function describePackage(p: StoredPackage): PackageInfo {
  return { digest: p.digest, appId: p.manifest.id, version: p.manifest.version, size: p.size, createdAt: p.createdAt, ...(p.catalog ? { catalog: true as const } : {}) };
}

/** A stored package as a .rootstock ZIP (sorted by path, timestamps the upload time); Rootstock-Package-Digest names it. */
function packageZip(pkg: StoredPackage, files: Record<string, Uint8Array>, name: string): Response {
  async function* entries(): AsyncIterable<ZipEntry> {
    for (const name of Object.keys(files).sort()) yield { name, data: files[name]! };
  }
  return new Response(zipStream(entries(), new Date(pkg.createdAt)), {
    headers: { "content-type": PACKAGE_MEDIA_TYPE, "content-disposition": `attachment; filename="${name}-${pkg.manifest.version}.rootstock"`, [PACKAGE_DIGEST_HEADER]: pkg.digest },
  });
}
