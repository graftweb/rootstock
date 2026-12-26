/*
 * Wiring of the server's modules for one invocation (the gateway's fetch, or a platform
 * entrypoint). Modules are cheap to create; what must outlive a request lives in their
 * module-level caches and in Durable Objects.
 */
import { createAuth } from "./auth/index.js";
import { createControl, type PlatformControl } from "./control/index.js";
import type { PlatformEnv } from "./env.js";
import { BINDINGS_SHIM_SOURCE, createInfra } from "./infra/index.js";
import type { Auth, Infra } from "./internal.js";
import { createObserve, type Observe } from "./observe/index.js";
import { createRuntime, type PlatformRuntime } from "./runtime/index.js";

export interface Modules {
  auth: Auth;
  control: PlatformControl;
  infra: Infra;
  runtime: PlatformRuntime;
  observe: Observe;
}

export function compose(env: PlatformEnv, ctx: { exports: unknown }): Modules {
  const exports = ctx as { exports: Record<string, unknown> };
  // auth asks control for manifests lazily, so control can be created after it.
  const auth = createAuth(env, { manifest: async (tenantId, appId) => (await control.active(tenantId, appId))?.manifest });
  const infra = createInfra(env, { auth });
  const control = createControl(env, { infra });
  const runtime = createRuntime(env, exports, { infra, auth, control }, { bindingsShim: BINDINGS_SHIM_SOURCE });
  return { auth, control, infra, runtime, observe: createObserve(env) };
}
