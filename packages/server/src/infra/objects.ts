import type { PlatformEnv } from "../env.js";
import type { AppStateObject } from "./appstate.js";
import type { KvObject } from "./kv.js";
import type { QueueObject } from "./queue.js";
import { appStateObjectName, resourceObjectName } from "./names.js";
import type { SqlObject } from "./sql.js";

/** Stubs of infra's Durable Objects by name (names.ts). */

function typed<T extends Rpc.DurableObjectBranded | undefined>(ns: DurableObjectNamespace): DurableObjectNamespace<T> {
  return ns as unknown as DurableObjectNamespace<T>;
}

export function sqlObject(env: PlatformEnv, name: string): DurableObjectStub<SqlObject> {
  const ns = typed<SqlObject>(env.SQL);
  return ns.get(ns.idFromName(name));
}

export function kvObject(env: PlatformEnv, name: string): DurableObjectStub<KvObject> {
  const ns = typed<KvObject>(env.KV);
  return ns.get(ns.idFromName(name));
}

export function appStateObject(env: PlatformEnv, tenantId: string, appId: string): DurableObjectStub<AppStateObject> {
  const ns = typed<AppStateObject>(env.APPSTATE);
  return ns.get(ns.idFromName(appStateObjectName(tenantId, appId)));
}

export function queueObject(env: PlatformEnv, tenantId: string, appId: string, binding: string): DurableObjectStub<QueueObject> {
  const ns = typed<QueueObject>(env.QUEUES);
  return ns.get(ns.idFromName(resourceObjectName(tenantId, appId, "queue", binding)));
}

export function ownSql(env: PlatformEnv, tenantId: string, appId: string, binding: string): DurableObjectStub<SqlObject> {
  return sqlObject(env, resourceObjectName(tenantId, appId, "sql", binding));
}
