import type { PlatformEnv } from "../env.js";
import { objectStub } from "../objects.js";
import type { AppStateObject } from "./appstate.js";
import type { KvObject } from "./kv.js";
import type { QueueObject } from "./queue.js";
import { appStateObjectName, resourceObjectName } from "./names.js";
import type { SqlObject } from "./sql.js";

/** Stubs of infra's Durable Objects by name (names.ts). */

export function sqlObject(env: PlatformEnv, name: string): DurableObjectStub<SqlObject> {
  return objectStub<SqlObject>(env, "SQL", name);
}

export function kvObject(env: PlatformEnv, name: string): DurableObjectStub<KvObject> {
  return objectStub<KvObject>(env, "KV", name);
}

export function appStateObject(env: PlatformEnv, tenantId: string, appId: string): DurableObjectStub<AppStateObject> {
  return objectStub<AppStateObject>(env, "APPSTATE", appStateObjectName(tenantId, appId));
}

export function queueObject(env: PlatformEnv, tenantId: string, appId: string, binding: string): DurableObjectStub<QueueObject> {
  return objectStub<QueueObject>(env, "QUEUES", resourceObjectName(tenantId, appId, "queue", binding));
}

export function ownSql(env: PlatformEnv, tenantId: string, appId: string, binding: string): DurableObjectStub<SqlObject> {
  return sqlObject(env, resourceObjectName(tenantId, appId, "sql", binding));
}
