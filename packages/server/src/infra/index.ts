import {
  isAppId,
  RootstockError,
  type AppUsage,
  type QueueInfo,
  type ResourceDecision,
  type ResourceRequest,
  type ResourceState,
  type RootstockManifest,
  type SharedResourceInfo,
} from "@graftweb/rootstock-protocol";
import { createAuth } from "../auth/index.js";
import { safeDecode } from "../http.js";
import type { PlatformEnv } from "../env.js";
import type { Infra, InfraDeps, RestorePoint } from "../internal.js";
import { locationOf } from "../objects.js";
import { logObject } from "../observe/index.js";
import type { ActiveConfig } from "./appstate.js";
import { queueSettings } from "./queue.js";
import { checkTimeZone, parseCron } from "./cron.js";
import { fingerprint, openSecret, sealSecret } from "./crypto.js";
import { exportApp } from "./export.js";
import { BINDING_PATTERN, checkBinding, checkSharedName, parseQuota, resourceObjectName, SHARED_NAME_PATTERN, sharedObjectName, type ResourceType } from "./names.js";
import { ownSql, queueObject } from "./objects.js";
import {
  appState,
  cached,
  decisionFor,
  invalidate,
  invalidateShared,
  permissions,
  quotaFor,
  readFromGranted,
  readFromResource,
  sharedAccess,
  sharedQuota,
  type BindingProps,
} from "./policy.js";
import { Namespace, SHARDS } from "./shards.js";
import { importBlob, importKv, importSql } from "./import.js";
import { unwrap } from "./result.js";
import { BINDINGS_KEY, RESOURCES_KEY } from "./shim.js";

export { SqlObject } from "./sql.js";
export { KvObject } from "./kv.js";
export { AppStateObject } from "./appstate.js";
export { QueueObject } from "./queue.js";
export { SqlBinding, KvBinding, BlobBinding, QueueBinding } from "./bindings.js";
export { BINDINGS_SHIM_MODULE, BINDINGS_SHIM_SOURCE, BINDINGS_KEY, RESOURCES_KEY } from "./shim.js";

/** Most resources, schedules, secrets and vars one manifest may declare. */
export const MANIFEST_LIMITS = { resources: 32, schedules: 32, secrets: 64, vars: 64 } as const;

/** Largest secret value. */
export const MAX_SECRET_BYTES = 64 * 1024;

const ENTRYPOINTS: Record<ResourceType, string> = { sql: "SqlBinding", kv: "KvBinding", blob: "BlobBinding", queue: "QueueBinding" };

interface ResolvedResource {
  binding: string;
  type: ResourceType;
  shared?: { name: string; access: "r" | "rw" };
  readFrom?: { appId: string; binding: string };
  request: ResourceRequest;
}

function resources(manifest: RootstockManifest): ResolvedResource[] {
  return Object.entries(manifest.resources ?? {}).map(([binding, request]) => {
    checkBinding(binding);
    const shared = "shared" in request && request.shared !== undefined ? { name: request.shared, access: request.access } : undefined;
    if (shared) {
      checkSharedName(shared.name);
      if (shared.access !== "r" && shared.access !== "rw") throw new RootstockError("E_MANIFEST_INVALID", `${binding}: access must be "r" or "rw"`);
    }
    const from = request.type === "sql" && request.readFrom !== undefined ? { appId: request.readFrom.app, binding: request.readFrom.binding } : undefined;
    if (from && (!isAppId(from.appId) || !BINDING_PATTERN.test(from.binding) || from.appId === manifest.id)) {
      throw new RootstockError("E_MANIFEST_INVALID", binding + ": readFrom must name another app and one of its bindings", { binding });
    }
    return { binding, type: request.type, request, ...(shared ? { shared } : {}), ...(from ? { readFrom: from } : {}) };
  });
}

/**
 * The infra parts of a manifest a deployment should be refused for: binding, secret and var
 * names, shared names, cron expressions and time zones. Control and the CLI call it before upload.
 */
export function checkManifestInfra(manifest: RootstockManifest): void {
  const counts = {
    resources: Object.keys(manifest.resources ?? {}).length,
    schedules: (manifest.schedules ?? []).length,
    secrets: (manifest.secrets ?? []).length,
    vars: Object.keys(manifest.vars ?? {}).length,
  };
  for (const [what, n] of Object.entries(counts) as [keyof typeof MANIFEST_LIMITS, number][]) {
    if (n > MANIFEST_LIMITS[what]) throw new RootstockError("E_MANIFEST_INVALID", `at most ${MANIFEST_LIMITS[what]} ${what}`, { [what]: n });
  }
  const names = new Set<string>();
  const claim = (name: string, what: string) => {
    if (!BINDING_PATTERN.test(name) || name === "RS" || name.startsWith("__rootstock")) {
      throw new RootstockError("E_MANIFEST_INVALID", `invalid ${what} name ${JSON.stringify(name)}`, { name });
    }
    if (names.has(name)) throw new RootstockError("E_MANIFEST_INVALID", `${name} is used twice in env`, { name });
    names.add(name);
  };
  for (const r of resources(manifest)) {
    claim(r.binding, "binding");
    if ("quota" in r.request && r.request.quota !== undefined) parseQuota(r.request.quota);
  }
  for (const s of manifest.secrets ?? []) claim(s.name, "secret");
  for (const name of Object.keys(manifest.vars ?? {})) claim(name, "var");
  const schedules = new Set<string>();
  for (const s of manifest.schedules ?? []) {
    if (!s.name || schedules.has(s.name)) throw new RootstockError("E_MANIFEST_INVALID", `schedule names must be unique and non-empty`, { schedule: s.name });
    schedules.add(s.name);
    parseCron(s.cron);
    checkTimeZone(s.timezone ?? "UTC");
  }
}

function activeConfig(manifest: RootstockManifest): ActiveConfig {
  checkManifestInfra(manifest);
  const list = resources(manifest);
  return {
    resources: list.map((r) => {
      const asked = "quota" in r.request && r.request.quota !== undefined ? parseQuota(r.request.quota) : undefined;
      const exports = r.request.type === "sql" && r.request.exports?.length ? [...r.request.exports] : undefined;
      return {
        binding: r.binding,
        type: r.type,
        ...(r.shared ? { shared: r.shared.name, access: r.shared.access } : {}),
        ...(r.readFrom ? { readFrom: r.readFrom } : {}),
        ...(exports ? { exports } : {}),
        ...(asked !== undefined ? { quota: asked } : {}),
      };
    }),
    queues: list
      .filter((r) => r.request.type === "queue")
      .map((r) => {
        const q = r.request as Extract<ResourceRequest, { type: "queue" }>;
        return { binding: r.binding, ...queueSettings(q) };
      }),
    schedules: (manifest.schedules ?? []).map((s) => ({ name: s.name, cron: s.cron, timezone: s.timezone ?? "UTC" })),
  };
}

export function createInfra(env: PlatformEnv, deps: InfraDeps = {}): Infra {
  const sqlObject = (tenantId: string, appId: string, binding: string) => ownSql(env, tenantId, appId, binding);
  /** The object behind a restore point: a SQL database, or a KV namespace's base or one of its shards. */
  const restorable = (tenantId: string, appId: string, p: Omit<RestorePoint, "bookmark">) => {
    if (p.type === "sql") return sqlObject(tenantId, appId, p.binding);
    const ns = ownNamespace(tenantId, appId, "kv", p.binding);
    return p.shard === undefined ? ns.base() : ns.shard(p.shard);
  };
  const ownNamespace = (tenantId: string, appId: string, type: "kv" | "blob", binding: string) => new Namespace(env, type, resourceObjectName(tenantId, appId, type, binding));
  const sharedNamespace = (tenantId: string, type: "kv" | "blob", name: string) => new Namespace(env, type, sharedObjectName(tenantId, type, name));

  async function grantDigest(tenantId: string, appId: string): Promise<string> {
    const granted = await permissions(env, deps, tenantId, appId);
    return granted
      .filter((p) => p.resource.startsWith("infra:"))
      .map((p) => `${p.resource}#${[...p.access].sort().join("")}`)
      .sort()
      .join(",");
  }

  const infra: Infra = {
    async appEnv(tenantId, appId, manifest, ctx) {
      checkManifestInfra(manifest);
      const stub = appState(env, tenantId, appId);
      const state = unwrap(await stub.snapshot());
      const list = resources(manifest);
      const granted = list.some((r) => r.shared || r.readFrom) ? await permissions(env, deps, tenantId, appId) : [];
      const out: Record<string, unknown> = {};
      const kinds: Record<string, ResourceType> = {};
      const decisions: Record<string, { granted: boolean; reason?: string }> = {};
      const location = locationOf(tenantId);
      for (const r of list) {
        const decision = decisionFor(state, r.binding);
        let ok = decision?.granted ?? true;
        let reason = decision?.reason;
        if (ok && r.shared && !sharedAccess(granted, r.type as "kv" | "blob", r.shared.name, r.shared.access)) {
          ok = false;
          reason ??= `infra:${r.type}:${r.shared.name} is not granted`;
        }
        if (ok && r.readFrom && !readFromGranted(granted, r.readFrom.appId, r.readFrom.binding)) {
          ok = false;
          reason ??= readFromResource(r.readFrom.appId, r.readFrom.binding) + " is not granted";
        }
        decisions[r.binding] = { granted: ok, ...(reason !== undefined ? { reason } : {}) };
        if (!ok) continue;
        const factory = ctx.exports[ENTRYPOINTS[r.type]] as ((options: { props: BindingProps }) => unknown) | undefined;
        if (typeof factory !== "function") throw new RootstockError("E_INTERNAL", `the platform worker does not export ${ENTRYPOINTS[r.type]}`);
        out[r.binding] = factory({
          props: {
            tenantId,
            appId,
            binding: r.binding,
            type: r.type,
            ...(r.shared ? { shared: r.shared } : {}),
            ...(r.readFrom ? { readFrom: r.readFrom } : {}),
            ...(location !== undefined ? { location } : {}),
          },
        });
        kinds[r.binding] = r.type;
      }
      const sealed = new Map(unwrap(await stub.secretsSealed()).map((s) => [s.name, s.sealed]));
      const missing: string[] = [];
      for (const s of manifest.secrets ?? []) {
        const value = sealed.get(s.name);
        if (value) out[s.name] = await openSecret(env.ROOTSTOCK_KEK, tenantId, appId, s.name, value);
        else if (s.required) missing.push(s.name);
      }
      if (missing.length > 0) throw new RootstockError("E_SECRET_MISSING", `required secrets not set: ${missing.join(", ")}`, { secrets: missing });
      for (const [name, value] of Object.entries(manifest.vars ?? {})) out[name] = String(value);
      out[BINDINGS_KEY] = kinds;
      out[RESOURCES_KEY] = decisions;
      return out;
    },

    envRevision(tenantId, appId) {
      return cached(`revision:${tenantId}:${appId}`, async () => {
        const state = unwrap(await appState(env, tenantId, appId).snapshot());
        const shared = state.active?.resources.some((r) => r.shared || r.readFrom) ? await grantDigest(tenantId, appId) : "";
        if (!shared) return String(state.revision);
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(shared)));
        return `${state.revision}-${[...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
      });
    },

    async preflight(tenantId, appId, manifest) {
      checkManifestInfra(manifest);
      const required = (manifest.secrets ?? []).filter((s) => s.required).map((s) => s.name);
      if (required.length === 0) return;
      const set = new Set(unwrap(await appState(env, tenantId, appId).secretList()).map((s) => s.name));
      const missing = required.filter((name) => !set.has(name));
      if (missing.length > 0) throw new RootstockError("E_SECRET_MISSING", `required secrets not set: ${missing.join(", ")}`, { secrets: missing });
    },

    async migrate(tenantId, appId, binding, migrations, options = {}) {
      checkBinding(binding);
      const outcome = unwrap(await sqlObject(tenantId, appId, binding).migrate(migrations, options));
      return { schemaVersion: outcome.schemaVersion, applied: outcome.applied };
    },

    async activate(tenantId, appId, manifest) {
      unwrap(await appState(env, tenantId, appId).activate({ tenantId, appId }, activeConfig(manifest)));
      invalidate(tenantId, appId);
    },

    async uninstall(tenantId, appId) {
      unwrap(await appState(env, tenantId, appId).uninstall());
      invalidate(tenantId, appId);
    },

    async purge(tenantId, appId, list) {
      for (const r of list) {
        checkBinding(r.binding);
        if (r.type === "sql") unwrap(await sqlObject(tenantId, appId, r.binding).purge());
        else if (r.type === "kv" || r.type === "blob") await ownNamespace(tenantId, appId, r.type, r.binding).purge();
        else if (r.type === "queue") unwrap(await queueObject(env, tenantId, appId, r.binding).clear());
      }
      // Messages written before queues had their own objects are still in the state object, which this clears too.
      unwrap(await appState(env, tenantId, appId).purgeData());
      await logObject(env, tenantId, appId).clear();
      invalidate(tenantId, appId);
    },

    async bookmarks(tenantId, appId, list, at) {
      const points: RestorePoint[] = [];
      for (const r of list) {
        if (r.type !== "sql" && r.type !== "kv") continue;
        checkBinding(r.binding);
        // A KV namespace is its base and its shards (shards.ts): each has its own history.
        const instances: (number | undefined)[] = r.type === "sql" ? [undefined] : [undefined, ...Array(SHARDS).keys()];
        for (const shard of instances) {
          const p = { type: r.type, binding: r.binding, ...(shard !== undefined ? { shard } : {}) };
          points.push({ ...p, bookmark: unwrap(await restorable(tenantId, appId, p).bookmark(at)) });
        }
      }
      return points;
    },

    async restore(tenantId, appId, points) {
      for (const p of points) {
        checkBinding(p.binding);
        const stub = () => restorable(tenantId, appId, p);
        // The object aborts itself to restart from the bookmark: the call may fail with that.
        const scheduled = await stub().restore(p.bookmark).catch(() => undefined);
        if (scheduled) unwrap(scheduled);
        // A new stub reaches the restarted object; it answers once the restore is done.
        unwrap(await stub().bookmark());
      }
      invalidate(tenantId, appId);
    },

    async setMigrations(tenantId, appId, binding, records) {
      checkBinding(binding);
      unwrap(await sqlObject(tenantId, appId, binding).setMigrations(records));
    },

    importSql(tenantId, appId, binding, body) {
      checkBinding(binding);
      return importSql(env, tenantId, appId, binding, body);
    },

    importKv(tenantId, appId, binding, body) {
      checkBinding(binding);
      return importKv(env, tenantId, appId, binding, body);
    },

    importBlob(tenantId, appId, binding, key, body, options) {
      checkBinding(binding);
      return importBlob(env, tenantId, appId, binding, key, body, options);
    },

    async purgeShared(tenantId, type, name) {
      checkSharedName(name);
      await sharedNamespace(tenantId, type, name).purge();
    },

    async purgeUser(tenantId, appId, userId) {
      return unwrap(await appState(env, tenantId, appId).purgeUser(userId));
    },

    async handle(request, url, tenantId) {
      if (url.pathname === "/v1/shared" || url.pathname.startsWith("/v1/shared/")) return handleShared(request, url, tenantId);
      const match = /^\/v1\/apps\/([^/]+)\/(resources|secrets|queues|schedules|usage|export)(?:\/(.*))?$/.exec(url.pathname);
      if (!match) return undefined;
      const appId = safeDecode(match[1]!);
      const section = match[2]!;
      const parts = match[3] === undefined ? [] : match[3].split("/").map(safeDecode);
      if (appId === undefined || parts.includes(undefined)) throw new RootstockError("E_REQUEST_INVALID", "malformed path");
      const rest = parts as string[];
      if (!isAppId(appId)) throw new RootstockError("E_NOT_FOUND", `invalid app id ${appId}`);
      const method = request.method.toUpperCase();
      const stub = appState(env, tenantId, appId);
      const notFound = () => new RootstockError("E_NOT_FOUND", `no such endpoint: ${method} ${url.pathname}`);

      if (section === "resources" && rest.length === 0) {
        if (method === "GET") return Response.json({ items: await resourceStates(tenantId, appId) });
        if (method === "PUT") {
          const decisions = parseDecisions(await readJson(request));
          const active = unwrap(await stub.snapshot()).active?.resources ?? [];
          const shared = new Set(active.filter((r) => r.shared).map((r) => r.binding));
          const readers = new Set(active.filter((r) => r.readFrom).map((r) => r.binding));
          for (const d of decisions) {
            if (d.quota !== undefined && shared.has(d.binding)) {
              throw new RootstockError("E_REQUEST_INVALID", `${d.binding} is a shared resource: its quota is the resource's own (PUT /v1/shared/{type}/{name})`, { binding: d.binding });
            }
            if (d.quota !== undefined && readers.has(d.binding)) {
              throw new RootstockError("E_REQUEST_INVALID", `${d.binding} reads another app's database, whose quota is that app's`, { binding: d.binding });
            }
          }
          unwrap(await stub.setDecisions({ tenantId, appId }, decisions));
          invalidate(tenantId, appId);
          return Response.json({ items: await resourceStates(tenantId, appId) });
        }
        throw notFound();
      }

      if (section === "secrets") {
        if (rest.length === 0 && method === "GET") return Response.json({ items: unwrap(await stub.secretList()) });
        if (rest.length !== 1) throw notFound();
        const name = rest[0]!;
        if (!BINDING_PATTERN.test(name)) throw new RootstockError("E_REQUEST_INVALID", `invalid secret name ${name}`);
        if (method === "GET") {
          const info = unwrap(await stub.secretList()).find((s) => s.name === name);
          return Response.json(info ?? { name, set: false });
        }
        if (method === "PUT") {
          const body = (await readJson(request)) as { value?: unknown };
          if (typeof body?.value !== "string") throw new RootstockError("E_REQUEST_INVALID", "the body must be { \"value\": \"…\" }");
          if (new TextEncoder().encode(body.value).byteLength > MAX_SECRET_BYTES) {
            throw new RootstockError("E_PAYLOAD_TOO_LARGE", `a secret is at most ${MAX_SECRET_BYTES} bytes`);
          }
          const sealed = await sealSecret(env.ROOTSTOCK_KEK, tenantId, appId, name, body.value);
          const info = unwrap(await stub.secretPut({ tenantId, appId }, name, sealed, await fingerprint(env.ROOTSTOCK_KEK, tenantId, body.value)));
          invalidate(tenantId, appId);
          return Response.json(info);
        }
        if (method === "DELETE") {
          const deleted = unwrap(await stub.secretDelete(name));
          invalidate(tenantId, appId);
          if (!deleted) throw new RootstockError("E_NOT_FOUND", `secret ${name} is not set`);
          return new Response(null, { status: 204 });
        }
        throw notFound();
      }

      if (section === "queues") {
        // Messages an earlier version kept in the app's state object show up here too.
        unwrap(await stub.moveQueues());
        if (rest.length === 0 && method === "GET") return Response.json({ items: await queueInfos(tenantId, appId) });
        if (rest.length >= 2 && rest[1] === "dead-letter") {
          const binding = rest[0]!;
          if (!BINDING_PATTERN.test(binding)) throw new RootstockError("E_NOT_FOUND", `no queue ${binding}`);
          const queue = queueObject(env, tenantId, appId, binding);
          if (rest.length === 2 && method === "GET") {
            const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 100) || 100, 1), 1000);
            return Response.json(unwrap(await queue.deadLetters(limit, url.searchParams.get("cursor") ?? undefined)));
          }
          const ids = await optionalIds(request);
          if (rest.length === 3 && rest[2] === "replay" && method === "POST") return Response.json({ replayed: unwrap(await queue.replay(ids)) });
          if (rest.length === 2 && method === "DELETE") return Response.json({ deleted: unwrap(await queue.purge(ids)) });
        }
        throw notFound();
      }

      if (section === "schedules" && rest.length === 0 && method === "GET") return Response.json({ items: unwrap(await stub.schedules()) });
      if (section === "usage" && rest.length === 0 && method === "GET") return Response.json(await usage(tenantId, appId));
      if (section === "export" && rest.length === 0 && method === "GET") {
        const state = unwrap(await stub.snapshot());
        const secrets = unwrap(await stub.secretList()).map((s) => s.name);
        return new Response(exportApp(env, tenantId, appId, state.active?.resources ?? [], secrets), {
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="${appId}.rsdata.zip"`,
          },
        });
      }
      throw notFound();
    },
  };

  async function resourceStates(tenantId: string, appId: string): Promise<ResourceState[]> {
    const state = unwrap(await appState(env, tenantId, appId).snapshot());
    const listed = state.active?.resources ?? [];
    const granted = listed.some((r) => r.shared || r.readFrom) ? await permissions(env, deps, tenantId, appId) : [];
    const states: ResourceState[] = await Promise.all(listed.map(async (r) => {
      const decision = decisionFor(state, r.binding);
      if (r.readFrom) {
        const ok = (decision?.granted ?? true) && readFromGranted(granted, r.readFrom.appId, r.readFrom.binding);
        return {
          binding: r.binding,
          type: r.type,
          readFrom: readFromResource(r.readFrom.appId, r.readFrom.binding),
          access: "r",
          granted: ok,
          ...(decision?.reason !== undefined ? { reason: decision.reason } : {}),
          decided: decision !== undefined,
        };
      }
      const sharedOk = r.shared ? sharedAccess(granted, r.type as "kv" | "blob", r.shared, r.access ?? "r") : undefined;
      const ok = (decision?.granted ?? true) && (!r.shared || sharedOk !== undefined);
      const quota = r.shared ? (await sharedQuota(env, tenantId, r.type as "kv" | "blob", r.shared)).quota : r.type !== "queue" ? quotaFor(state, r.binding) : undefined;
      return {
        binding: r.binding,
        type: r.type,
        ...(r.shared ? { shared: `infra:${r.type}:${r.shared}`, access: decision?.access === "r" ? "r" : (sharedOk ?? r.access) } : {}),
        ...(r.exports ? { exports: r.exports } : {}),
        granted: ok,
        ...(quota !== undefined ? { quota } : {}),
        ...(decision?.reason !== undefined ? { reason: decision.reason } : {}),
        decided: decision !== undefined,
      };
    }));
    for (const d of state.decisions) {
      if (!listed.some((r) => r.binding === d.binding)) {
        states.push({ binding: d.binding, type: "kv", granted: d.granted, ...(d.quota !== undefined ? { quota: d.quota } : {}), decided: true });
      }
    }
    return states;
  }

  /** The active manifest's queues, as their objects see them. */
  async function queueInfos(tenantId: string, appId: string): Promise<QueueInfo[]> {
    const state = unwrap(await appState(env, tenantId, appId).snapshot());
    return Promise.all((state.active?.queues ?? []).map(async ({ binding, ...settings }) => unwrap(await queueObject(env, tenantId, appId, binding).info(binding, settings))));
  }

  async function usage(tenantId: string, appId: string): Promise<AppUsage> {
    const stub = appState(env, tenantId, appId);
    unwrap(await stub.moveQueues());
    const state = unwrap(await stub.snapshot());
    const queues = await queueInfos(tenantId, appId);
    const out: AppUsage = { appId, resources: {} };
    await Promise.all(
      (state.active?.resources ?? [])
        .filter((r) => !r.shared && !r.readFrom)
        .map(async (r) => {
          const quota = quotaFor(state, r.binding);
          if (r.type === "sql") {
            const u = unwrap(await sqlObject(tenantId, appId, r.binding).usage());
            out.resources[r.binding] = { type: "sql", bytes: u.bytes, quota, reads: u.rowsRead, writes: u.rowsWritten };
          } else if (r.type === "kv" || r.type === "blob") {
            const u = await ownNamespace(tenantId, appId, r.type, r.binding).usage();
            out.resources[r.binding] = { type: r.type, bytes: u.bytes, quota, objects: u.objects };
          } else {
            const q = queues.find((q) => q.binding === r.binding);
            out.resources[r.binding] = {
              type: "queue",
              backlog: q?.backlog ?? 0,
              ...(q?.oldestAgeMs !== undefined ? { oldestAgeMs: q.oldestAgeMs } : {}),
              ...(q?.backlogAlert !== undefined ? { backlogAlert: q.backlogAlert, alerting: q.alerting } : {}),
            };
          }
        }),
    );
    return out;
  }

  async function sharedInfo(tenantId: string, type: "kv" | "blob", name: string, grants: { appId: string; resource: string; access: string[] }[]): Promise<SharedResourceInfo> {
    const resource = `infra:${type}:${name}`;
    const [u, q] = await Promise.all([sharedNamespace(tenantId, type, name).usage(), sharedQuota(env, tenantId, type, name)]);
    return {
      type,
      name,
      resource,
      bytes: u.bytes,
      objects: u.objects,
      quota: q.quota,
      quotaSet: q.set,
      grantees: grants.filter((g) => g.resource === resource).map((g) => ({ appId: g.appId, access: g.access.includes("w") ? "rw" : "r" })),
    };
  }

  /** /v1/shared and /v1/shared/{type}/{name}: the tenant's shared resources. */
  async function handleShared(request: Request, url: URL, tenantId: string): Promise<Response> {
    const method = request.method.toUpperCase();
    const grants = () => (deps.auth ?? createAuth(env)).infraGrants(tenantId);
    if (url.pathname === "/v1/shared") {
      if (method !== "GET") throw new RootstockError("E_NOT_FOUND", `no such endpoint: ${method} ${url.pathname}`);
      const all = await grants();
      const names = [...new Set(all.map((g) => g.resource))]
        .map((resource) => /^infra:(kv|blob):(.+)$/.exec(resource))
        .filter((m): m is RegExpExecArray => m !== null && SHARED_NAME_PATTERN.test(m[2]!))
        .sort((a, b) => (a[0] < b[0] ? -1 : 1));
      return Response.json({ items: await Promise.all(names.map((m) => sharedInfo(tenantId, m[1] as "kv" | "blob", m[2]!, all))) });
    }
    const m = /^\/v1\/shared\/(kv|blob)\/(.+)$/.exec(url.pathname);
    const name = m ? (safeDecode(m[2]!) ?? "") : "";
    if (!m || !SHARED_NAME_PATTERN.test(name)) throw new RootstockError("E_NOT_FOUND", `no such shared resource: ${url.pathname}`);
    const type = m[1] as "kv" | "blob";
    if (method === "GET") return Response.json(await sharedInfo(tenantId, type, name, await grants()));
    if (method === "PUT") {
      const body = (await readJson(request)) as { quota?: unknown };
      const quota = body?.quota;
      if (quota !== null && (typeof quota !== "number" || !Number.isInteger(quota) || quota < 0)) {
        throw new RootstockError("E_REQUEST_INVALID", 'the body must be { "quota": <bytes> } or { "quota": null }');
      }
      unwrap(await sharedNamespace(tenantId, type, name).base().setQuota(quota));
      invalidateShared(tenantId, type, name);
      return Response.json(await sharedInfo(tenantId, type, name, await grants()));
    }
    if (method === "DELETE") {
      const holders = (await grants()).filter((g) => g.resource === `infra:${type}:${name}`).map((g) => g.appId);
      if (holders.length > 0 && url.searchParams.get("force") !== "true") {
        throw new RootstockError("E_CONFLICT", "apps still have grants on the resource; delete with ?force=true to empty it anyway", { grantees: holders });
      }
      const deleted = await sharedNamespace(tenantId, type, name).clear();
      invalidateShared(tenantId, type, name);
      return Response.json({ deleted });
    }
    throw new RootstockError("E_NOT_FOUND", `no such endpoint: ${method} ${url.pathname}`);
  }

  return infra;
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new RootstockError("E_REQUEST_INVALID", "the body must be JSON");
  }
}

async function optionalIds(request: Request): Promise<string[] | undefined> {
  const text = await request.text();
  if (!text) return undefined;
  let body: { ids?: unknown };
  try {
    body = JSON.parse(text) as { ids?: unknown };
  } catch {
    throw new RootstockError("E_REQUEST_INVALID", "the body must be JSON");
  }
  if (body.ids === undefined) return undefined;
  if (!Array.isArray(body.ids) || !body.ids.every((id) => typeof id === "string")) throw new RootstockError("E_REQUEST_INVALID", "ids must be strings");
  return body.ids as string[];
}

function parseDecisions(body: unknown): ResourceDecision[] {
  if (!Array.isArray(body)) throw new RootstockError("E_REQUEST_INVALID", "the body must be an array of ResourceDecision");
  const seen = new Set<string>();
  return body.map((d: Partial<ResourceDecision>, i) => {
    const issue = (what: string) => new RootstockError("E_REQUEST_INVALID", `decision ${i}: ${what}`, { index: i });
    if (typeof d?.binding !== "string" || !BINDING_PATTERN.test(d.binding)) throw issue("binding must be a binding name");
    if (seen.has(d.binding)) throw issue(`${d.binding} appears twice`);
    seen.add(d.binding);
    if (typeof d.granted !== "boolean") throw issue("granted must be a boolean");
    if (d.quota !== undefined && (!Number.isInteger(d.quota) || d.quota < 0)) throw issue("quota must be a non-negative integer of bytes");
    if (d.access !== undefined && d.access !== "r" && d.access !== "rw") throw issue('access must be "r" or "rw"');
    if (d.reason !== undefined && typeof d.reason !== "string") throw issue("reason must be a string");
    return {
      binding: d.binding,
      granted: d.granted,
      ...(d.quota !== undefined ? { quota: d.quota } : {}),
      ...(d.access !== undefined ? { access: d.access } : {}),
      ...(d.reason !== undefined ? { reason: d.reason } : {}),
    };
  });
}
