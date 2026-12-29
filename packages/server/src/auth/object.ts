/*
 * The AUTH Durable Object: one per tenant, plus one for the platform. It runs AuthState methods;
 * callers reach them through durableBackend in ./auth.ts.
 */
import { DurableObject } from "cloudflare:workers";
import { colo } from "../colo.js";
import type { PlatformEnv } from "../env.js";
import { AuthState } from "./store.js";
import type { AuthMethod } from "./store.js";

export class AuthObject extends DurableObject<PlatformEnv> {
  private readonly state: AuthState;

  constructor(ctx: DurableObjectState, env: PlatformEnv) {
    super(ctx, env);
    this.state = new AuthState(ctx.storage.sql);
  }

  /** Where this object runs (Cloudflare's colo), for GET /v1/tenants/{id}/placement. */
  colo(): Promise<string | null> {
    return colo();
  }

  run(method: AuthMethod, args: unknown[]): unknown {
    const fn = this.state[method] as unknown;
    if (typeof fn !== "function" || method.startsWith("_")) throw new Error(`no method ${String(method)}`);
    return this.ctx.storage.transactionSync(() => (fn as (...a: unknown[]) => unknown).apply(this.state, args));
  }
}
