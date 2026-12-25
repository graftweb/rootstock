/*
 * Wiring of the server's modules for one invocation (the gateway's fetch, or a platform
 * entrypoint). Modules are cheap to create; what must outlive a request lives in their
 * module-level caches and in Durable Objects.
 */
import { createAuth } from "./auth/index.js";
import { createControl } from "./control/index.js";
import type { PlatformEnv } from "./env.js";
import { standInInfra } from "./gateway/stand-ins.js";
import type { Auth, Control, Infra } from "./internal.js";
import { createRuntime, type PlatformRuntime } from "./runtime/index.js";

export interface Modules {
  auth: Auth;
  control: Control;
  infra: Infra;
  runtime: PlatformRuntime;
}

export function compose(env: PlatformEnv, ctx: { exports: unknown }): Modules {
  const exports = ctx as { exports: Record<string, unknown> };
  const infra = standInInfra();
  const control = createControl(env, { infra });
  const auth = createAuth(env, { manifest: async (tenantId, appId) => (await control.active(tenantId, appId))?.manifest });
  const runtime = createRuntime(env, exports, { infra, auth, control });
  return { auth, control, infra, runtime };
}
