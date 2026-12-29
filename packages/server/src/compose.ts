/*
 * Wiring of the server's modules for one invocation (the gateway's fetch, or a platform
 * entrypoint). Modules are cheap to create; what must outlive a request lives in their
 * module-level caches and in Durable Objects.
 */
import { createAuth } from "./auth/index.js";
import { createControl, type PlatformControl } from "./control/index.js";
import type { PlatformEnv } from "./env.js";
import { BINDINGS_SHIM_SOURCE, createInfra } from "./infra/index.js";
import type { DeploymentCheck } from "@graftweb/rootstock-protocol";
import type { ActiveApp, Auth, Infra } from "./internal.js";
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
  const auth = createAuth(env, {
    manifest: async (tenantId, appId) => (await control.active(tenantId, appId))?.manifest,
    tenantDeleted: (tenantId) => control.deleteTenant(tenantId),
    tenantPlaced: (tenantId, location) => control.placeTenant(tenantId, location),
    packageManifest: (tenantId, appId, digest) => control.packageManifest(tenantId, appId, digest),
  });
  const infra = createInfra(env, { auth });
  // control's smoke check runs on the runtime, created after it.
  const control = createControl(env, { infra, check: (tenantId, app) => check(tenantId, app), grants: auth.grants });
  const runtime = createRuntime(env, exports, { infra, auth, control }, { bindingsShim: BINDINGS_SHIM_SOURCE });
  const observe = createObserve(env);

  /** Deliver the health event to a deployment that is not active yet; the outcome also goes into the app's log. */
  async function check(tenantId: string, app: ActiveApp): Promise<DeploymentCheck> {
    const appId = app.deployment.appId;
    const principal = auth.appPrincipal(tenantId, appId, crypto.randomUUID());
    const started = Date.now();
    let out: DeploymentCheck;
    try {
      const res = await runtime.deliver(app, { type: "health", event: { deployment: app.deployment.id, version: app.deployment.version } }, principal);
      const wallMs = Date.now() - started;
      if (res.ok || res.status === 404) {
        await res.body?.cancel();
        out = { result: res.ok ? "passed" : "none", status: res.status, wallMs };
      } else out = { result: "failed", status: res.status, wallMs, error: describeFailure(res.status, await res.text().catch(() => "")) };
    } catch (e) {
      out = { result: "failed", status: 0, wallMs: Date.now() - started, error: (e instanceof Error ? e.message : String(e)).slice(0, 500) };
    }
    const waitUntil = (ctx as { waitUntil?: (p: Promise<unknown>) => void }).waitUntil;
    if (typeof waitUntil === "function") {
      const entry = { type: "event" as const, occurredAt: started, requestId: principal.requestId, deployment: app.deployment.id, event: "health" as const, status: out.status, wallMs: out.wallMs };
      observe.record({ waitUntil: (p) => waitUntil.call(ctx, p) }, tenantId, appId, [out.error ? { ...entry, error: out.error } : entry]);
    }
    return out;
  }

  return { auth, control, infra, runtime, observe };
}

/** What a failed health answer said: the error message of a JSON error body, else the start of the body. */
function describeFailure(status: number, body: string): string {
  let text = body;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; detail?: { cause?: string } } };
    if (parsed?.error?.message) text = parsed.error.message + (parsed.error.detail?.cause ? ": " + parsed.error.detail.cause : "");
  } catch {
    // Not JSON: the text itself.
  }
  return ("status " + status + (text ? ", " + text : "")).slice(0, 500);
}
