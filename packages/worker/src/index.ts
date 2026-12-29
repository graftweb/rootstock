/*
 * The Worker SDK for Rootstock app backends. The platform already puts the caller's principal on
 * ctx and maps platform events to scheduled(), queue(), health() and purgeUser(); defineWorker adds the types, reads the
 * principal from the request where a test harness did not set ctx.principal, and turns a thrown
 * RootstockError (requireScope's, for example) into its JSON error response.
 */
import {
  AUTHORIZATION_REASON_ORDER,
  PRINCIPAL_HEADER,
  REQUEST_ID_HEADER,
  RootstockError,
  authorizationError,
  decodePrincipal,
  type HealthEvent,
  type MessageBatch,
  type Principal,
  type RootstockPlatform,
  type ScheduledEvent,
  type UserPurgeEvent,
} from "@graftweb/rootstock-protocol";

export type {
  AppAuditEntry,
  AppFetcher,
  AuthorizationDenied,
  AuthorizationReason,
  BlobMeta,
  BlobObject,
  BlobStore,
  ErrorCode,
  HealthEvent,
  KvStore,
  MessageBatch,
  Principal,
  PrincipalKind,
  Queue,
  QueueMessage,
  RootstockPlatform,
  ScheduledEvent,
  SqlBatchOptions,
  SqlBudget,
  SqlDatabase,
  SqlExpectation,
  SqlRange,
  SqlResult,
  SqlStatement,
  SqlValue,
  UserPurgeEvent,
} from "@graftweb/rootstock-protocol";
export { RootstockError } from "@graftweb/rootstock-protocol";

/** What every handler gets as ctx. */
export interface WorkerContext {
  /** Who is calling, as the gateway established it. scopes is already the effective set. */
  readonly principal: Principal;
  /** Keep the worker alive for a promise after the response; env.RS stops at the invocation's wall clock (E_CONTEXT_EXPIRED). */
  waitUntil(promise: Promise<unknown>): void;
}

/** env as an app worker sees it: its granted bindings, secrets and vars, and env.RS. */
export type WorkerEnv<Env> = Env & { RS: RootstockPlatform };

export interface WorkerHandlers<Env = Record<string, unknown>> {
  fetch?(request: Request, env: WorkerEnv<Env>, ctx: WorkerContext): Response | Promise<Response>;
  scheduled?(event: ScheduledEvent, env: WorkerEnv<Env>, ctx: WorkerContext): void | Promise<void>;
  queue?(batch: MessageBatch, env: WorkerEnv<Env>, ctx: WorkerContext): void | Promise<void>;
  /**
   * The smoke check of a new deployment, after its migrations and before it takes traffic. Return
   * nothing (or a 2xx) to pass; throw, or return any other status, to fail the deployment and keep
   * the active one. It has 10 s, loading included. Without it, loading the worker is the check.
   */
  health?(event: HealthEvent, env: WorkerEnv<Env>, ctx: WorkerContext): void | Response | Promise<void | Response>;
  /**
   * The host asked to remove a user's data: delete what the app keeps about event.userId. Returning
   * confirms the purge; throwing reports it as failed. Without this handler the app reports that it
   * does not support user purges.
   */
  purgeUser?(event: UserPurgeEvent, env: WorkerEnv<Env>, ctx: WorkerContext): void | Promise<void>;
}

/** The principal the gateway put on a request (undefined when there is none). */
export function principalOf(request: Request): Principal | undefined {
  const value = request.headers.get(PRINCIPAL_HEADER);
  return value ? decodePrincipal(value) : undefined;
}

/** Whether a principal has a scope ("*" has every scope). */
export function hasScope(principal: Principal, scope: string): boolean {
  return principal.scopes.includes("*") || principal.scopes.includes(scope);
}

/**
 * Throws unless the principal (or ctx.principal) has every one of the scopes. detail.missing lists
 * the missing scopes; detail.permissions has the full names of those of the reason reported, with
 * appId, userId and reason (principal: a scope the gateway did not take away, so one the target does
 * not offer this kind of caller, with detail.principal). The code follows the reason: E_FORBIDDEN (the user's ceiling, a scope
 * the target does not offer this kind of caller, or no reason), E_SCOPE_NOT_GRANTED (the grant of
 * the app the request comes through), E_CONSENT_REQUIRED (the user's consent). With several reasons,
 * the gateway's order decides (AUTHORIZATION_REASON_ORDER): a missing consent first, then a grant,
 * then the ceiling, then the kind of caller.
 */
export function requireScope(who: Principal | WorkerContext, ...scopes: string[]): void {
  const principal = "principal" in who ? who.principal : who;
  const missing = scopes.filter((s) => !hasScope(principal, s));
  if (!missing.length) return;
  const full = (s: string) => (principal.target !== undefined ? `app:${principal.target}:${s}` : s);
  const denied = principal.denied ?? {};
  // A missing scope the gateway did not take away is one the target does not offer this kind of caller.
  const reasonOf = (s: string) => denied[s] ?? "principal";
  const reason = AUTHORIZATION_REASON_ORDER.find((r) => missing.some((s) => reasonOf(s) === r))!;
  const lacking = missing.filter((s) => reasonOf(s) === reason);
  throw authorizationError(
    "needs " + missing.join(", "),
    {
      permissions: lacking.map(full),
      ...(principal.appId !== undefined ? { appId: principal.appId } : {}),
      ...(principal.userId !== undefined ? { userId: principal.userId } : {}),
      reason,
      ...(reason === "principal" ? { principal: principal.kind === "app" ? ("app" as const) : principal.userId === undefined ? ("anonymous" as const) : ("user" as const) } : {}),
    },
    { missing },
  );
}

/** Throws E_UNAUTHENTICATED unless a user is behind the call; returns the user id. */
export function requireUser(who: Principal | WorkerContext): string {
  const principal = "principal" in who ? who.principal : who;
  if (principal.userId === undefined) throw new RootstockError("E_UNAUTHENTICATED", "this needs a signed-in user");
  return principal.userId;
}

/** The context the platform passes to the worker's handlers, before defineWorker adds the principal's helpers. */
export type PlatformContext = { waitUntil(promise: Promise<unknown>): void; principal?: Principal };

function withPrincipal(ctx: PlatformContext, request?: Request): WorkerContext {
  if (ctx.principal) return ctx as WorkerContext;
  const principal = request ? principalOf(request) : undefined;
  if (!principal) throw new RootstockError("E_INTERNAL", "no principal: the worker is not running behind the Rootstock gateway");
  return { principal, waitUntil: (p) => ctx.waitUntil(p) };
}

/** Define an app worker: `export default defineWorker<Env>({ fetch(request, env, ctx) { … } })`. */
export function defineWorker<Env = Record<string, unknown>>(handlers: WorkerHandlers<Env>) {
  return {
    async fetch(request: Request, env: WorkerEnv<Env>, ctx: PlatformContext): Promise<Response> {
      const requestId = request.headers.get(REQUEST_ID_HEADER) ?? undefined;
      try {
        if (!handlers.fetch) throw new RootstockError("E_NOT_FOUND", "this worker has no fetch handler");
        return await handlers.fetch(request, env, withPrincipal(ctx, request));
      } catch (e) {
        if (e instanceof RootstockError) return e.toResponse(requestId);
        throw e;
      }
    },
    ...(handlers.scheduled && {
      async scheduled(event: ScheduledEvent, env: WorkerEnv<Env>, ctx: PlatformContext): Promise<void> {
        await handlers.scheduled!(event, env, withPrincipal(ctx));
      },
    }),
    ...(handlers.queue && {
      async queue(batch: MessageBatch, env: WorkerEnv<Env>, ctx: PlatformContext): Promise<void> {
        await handlers.queue!(batch, env, withPrincipal(ctx));
      },
    }),
    ...(handlers.health && {
      async health(event: HealthEvent, env: WorkerEnv<Env>, ctx: PlatformContext): Promise<Response | void> {
        try {
          return await handlers.health!(event, env, withPrincipal(ctx));
        } catch (e) {
          if (e instanceof RootstockError) return e.toResponse(ctx.principal?.requestId);
          throw e;
        }
      },
    }),
    ...(handlers.purgeUser && {
      async purgeUser(event: UserPurgeEvent, env: WorkerEnv<Env>, ctx: PlatformContext): Promise<void> {
        await handlers.purgeUser!(event, env, withPrincipal(ctx));
      },
    }),
  };
}

export { router } from "./router.js";
export type { AddRoute, RouteContext, RouteHandler, RouteOptions, Router } from "./router.js";
