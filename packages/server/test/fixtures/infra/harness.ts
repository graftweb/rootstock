/*
 * A platform worker for the infra integration test: infra's objects and entrypoints, a minimal
 * events entrypoint and a loader for test apps. The app worker gets the bindings shim and a
 * wrapper main module like the runtime's.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import type { PlatformEvent, PlatformEventOutcome, RootstockManifest } from "@graftweb/rootstock-protocol";
import { RootstockError } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "../../../src/env.js";
import { BINDINGS_SHIM_MODULE, BINDINGS_SHIM_SOURCE, createInfra, KvObject as BaseKvObject } from "../../../src/infra/index.js";
import { contentStore } from "../../../src/infra/content.js";
import { resourceObjectName } from "../../../src/infra/names.js";
import { unwrap, type Result } from "../../../src/infra/result.js";
import { Namespace, SHARDS } from "../../../src/infra/shards.js";

// Module specifiers resolve relative to the importing module: "__rootstock/main.js" imports "./bindings.js".
import { grants } from "./auth-stub.js";

export { SqlObject, QueueObject, SqlBinding, KvBinding, BlobBinding, QueueBinding } from "../../../src/infra/index.js";
import { AppStateObject as PlatformAppState } from "../../../src/infra/index.js";
import { appStateObject } from "../../../src/infra/objects.js";

/** The platform's state object, plus a way to write queues the way earlier versions kept them. */
export class AppStateObject extends PlatformAppState {
  async seedLegacy(queue: string, messages: { id: string; body: string; attempts: number }[], dead: { id: string; body: string; attempts: number }[]): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    for (const m of messages) sql.exec("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, NULL)", m.id, queue, m.body, m.attempts, now, now);
    for (const d of dead) sql.exec("INSERT INTO dead VALUES (?, ?, ?, ?, ?, ?, ?)", d.id, queue, d.body, d.attempts, now, now, "seeded");
    sql.exec("INSERT INTO dedup VALUES (?, ?, ?)", queue, "seeded-key", now + 600_000);
    sql.exec("DELETE FROM config WHERE key = 'queues'");
    // As an earlier version would have: its alarm delivers the queue.
    await this.ctx.storage.setAlarm(now);
  }
}

/** KvObject, and a way to write rows the way a namespace held them before it was split. */
export class KvObject extends BaseKvObject {
  async seedLegacy(type: "kv" | "blob", rows: { key: string; value: string }[]): Promise<void> {
    const sql = this.ctx.storage.sql;
    for (const { key, value } of rows) {
      const bytes = new TextEncoder().encode(value);
      if (type === "kv") {
        sql.exec("INSERT OR REPLACE INTO kv VALUES (?, ?, 0, ?, NULL, NULL)", key, bytes.buffer, bytes.byteLength + new TextEncoder().encode(key).byteLength);
      } else {
        const content = crypto.randomUUID().replaceAll("-", "");
        await contentStore(this.env).put(content, bytes.buffer, bytes.byteLength);
        sql.exec("INSERT OR REPLACE INTO blobs VALUES (?, ?, ?, ?, NULL, NULL, ?)", key, bytes.byteLength, content, Date.now(), content);
      }
    }
  }
}

function namespace(env: PlatformEnv, tenantId: string, appId: string, type: "kv" | "blob", binding: string): Namespace {
  return new Namespace(env, type, resourceObjectName(tenantId, appId, type, binding));
}

const WRAPPER = `
import { wrapEnv } from "./bindings.js";
import app from "../app.js";
export default {
  async fetch(request, env, ctx) {
    const wrapped = wrapEnv(env);
    const url = new URL(request.url);
    if (url.pathname === "/__rootstock/events/scheduled") {
      await app.scheduled(await request.json(), wrapped, ctx);
      return new Response("ok");
    }
    if (url.pathname === "/__rootstock/events/queue") {
      const event = await request.json();
      const ack = [], retry = [];
      const messages = event.messages.map((m) => ({ ...m, ack() { ack.push(m.id); }, retry(o) { retry.push({ id: m.id, delaySeconds: o && o.delaySeconds }); } }));
      await app.queue({ queue: event.queue, messages, ackAll() { for (const m of messages) m.ack(); }, retryAll(o) { for (const m of messages) m.retry(o); } }, wrapped, ctx);
      return Response.json({ ack, retry });
    }
    return app.fetch(request, wrapped, ctx);
  },
};
`;

interface Installed {
  manifest: RootstockManifest;
  code: string;
}

const installed = new Map<string, Installed>();
/** Apps the test took offline: their deliveries answer as the runtime does for a suspended app. */
const offline = new Set<string>();
let generation = 0;

async function load(env: PlatformEnv, ctx: ExecutionContext, tenantId: string, appId: string) {
  const app = installed.get(`${tenantId}/${appId}`);
  if (!app) throw new RootstockError("E_NO_DEPLOYMENT", "not installed");
  const infra = createInfra(env);
  const revision = await infra.envRevision(tenantId, appId);
  const appEnv = await infra.appEnv(tenantId, appId, app.manifest, ctx as unknown as { exports: Record<string, unknown> });
  return (env.LOADER as unknown as { get(name: string, code: () => unknown): { getEntrypoint(): Fetcher } }).get(
    `${tenantId}/${appId}/${generation}/${revision}`,
    () => ({
      compatibilityDate: "2026-12-01",
      mainModule: "__rootstock/main.js",
      modules: { "__rootstock/main.js": WRAPPER, [BINDINGS_SHIM_MODULE]: BINDINGS_SHIM_SOURCE, "app.js": app.code },
      env: appEnv,
      globalOutbound: null,
    }),
  );
}

export class EventsEntrypoint extends WorkerEntrypoint<PlatformEnv> {
  async deliver(tenantId: string, appId: string, event: PlatformEvent): Promise<PlatformEventOutcome> {
    try {
      if (offline.has(`${tenantId}/${appId}`)) throw new RootstockError("E_APP_SUSPENDED", "the app is suspended");
      const worker = await load(this.env, this.ctx, tenantId, appId);
      const response = await worker.getEntrypoint().fetch(`http://app/__rootstock/events/${event.type}`, {
        method: "POST",
        body: JSON.stringify(event.event),
      });
      const text = await response.text();
      let result;
      try {
        result = event.type === "queue" ? JSON.parse(text) : undefined;
      } catch {
        result = undefined;
      }
      return { status: response.status, result };
    } catch (error) {
      return { status: 0, error: String(error), ...(error instanceof RootstockError ? { code: error.code } : {}) };
    }
  }
}

export default {
  async fetch(request: Request, env: PlatformEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const [, tenantId, appId, action] = url.pathname.split("/");
    try {
      if (!tenantId || !appId) throw new RootstockError("E_NOT_FOUND", "no app");
      const infra = createInfra(env);
      if (action === "install") {
        const body = (await request.json()) as Installed & { migrations?: Record<string, { name: string; sql: string }[]>; dryRun?: boolean; skipPrepare?: boolean };
        if (!body.skipPrepare) await infra.preflight(tenantId, appId, body.manifest);
        for (const [binding, list] of Object.entries(body.migrations ?? {})) {
          await infra.migrate(tenantId, appId, binding, list, { dryRun: body.dryRun });
        }
        if (body.dryRun) return Response.json({ ok: true });
        installed.set(`${tenantId}/${appId}`, { manifest: body.manifest, code: body.code });
        generation++;
        await infra.activate(tenantId, appId, body.manifest);
        return Response.json({ ok: true });
      }
      if (action === "migrate") {
        const body = (await request.json()) as { binding: string; migrations: { name: string; sql: string }[]; dryRun?: boolean };
        return Response.json(await infra.migrate(tenantId, appId, body.binding, body.migrations, { dryRun: body.dryRun }));
      }
      if (action === "grant") {
        grants.set(`${tenantId}/${appId}`, await request.json());
        return Response.json({ ok: true });
      }
      if (action === "legacy") {
        const body = (await request.json()) as { queue: string; messages: { id: string; body: string; attempts: number }[]; dead: { id: string; body: string; attempts: number }[] };
        await (appStateObject(env, tenantId, appId) as unknown as { seedLegacy(...args: unknown[]): Promise<void> }).seedLegacy(body.queue, body.messages, body.dead);
        return Response.json({ ok: true });
      }
      if (action === "offline") {
        const key = `${tenantId}/${appId}`;
        if (url.searchParams.get("on") === "false") offline.delete(key);
        else offline.add(key);
        return Response.json({ ok: true });
      }
      if (action === "uninstall") {
        await infra.uninstall(tenantId, appId);
        return Response.json({ ok: true });
      }
      if (action === "admin") {
        const path = "/v1/apps/" + appId + url.pathname.slice(`/${tenantId}/${appId}/admin`.length);
        const response = await infra.handle(new Request(new URL(path + url.search, url), request), new URL(path + url.search, url), tenantId);
        return response ?? new RootstockError("E_NOT_FOUND", "not infra's").toResponse();
      }
      if (action === "shared") {
        const path = "/v1/shared" + url.pathname.slice(`/${tenantId}/${appId}/shared`.length);
        const response = await infra.handle(new Request(new URL(path + url.search, url), request), new URL(path + url.search, url), tenantId);
        return response ?? new RootstockError("E_NOT_FOUND", "not infra's").toResponse();
      }
      if (action === "legacy-kv") {
        const body = (await request.json()) as { type: "kv" | "blob"; binding: string; rows: { key: string; value: string }[] };
        await (namespace(env, tenantId, appId, body.type, body.binding).base() as unknown as DurableObjectStub<KvObject>).seedLegacy(body.type, body.rows);
        return Response.json({ ok: true });
      }
      if (action === "shards") {
        const type = url.searchParams.get("type") as "kv" | "blob";
        const ns = namespace(env, tenantId, appId, type, url.searchParams.get("binding")!);
        const count = async (stub: DurableObjectStub<BaseKvObject>) => {
          const u = unwrap((type === "kv" ? await stub.kvUsage() : await stub.blobUsage()) as Result<{ keys?: number; objects?: number }>);
          return u.keys ?? u.objects ?? 0;
        };
        return Response.json({ shards: await Promise.all([...Array(SHARDS).keys()].map((i) => count(ns.shard(i)))), base: await count(ns.base()) });
      }
      if (action === "app") {
        const worker = await load(env, ctx, tenantId, appId);
        const path = url.pathname.slice(`/${tenantId}/${appId}/app`.length) || "/";
        return await worker.getEntrypoint().fetch(new Request(new URL(path + url.search, "http://app"), request));
      }
      throw new RootstockError("E_NOT_FOUND", "unknown action");
    } catch (error) {
      const e = error instanceof RootstockError ? error : new RootstockError("E_INTERNAL", String(error));
      return e.toResponse();
    }
  },
};
