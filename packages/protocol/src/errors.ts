/** Error codes the gateway, the admin API and the bindings use. Each has an HTTP status and a hint. */
export const ERRORS = {
  E_UNAUTHENTICATED: { status: 401, hint: "Send a Rootstock access token as a Bearer token; get one from POST /v1/token with a host-signed assertion." },
  E_TOKEN_INVALID: { status: 401, hint: "The token's signature, issuer, audience, tenant or lifetime does not check out. Get a new one." },
  E_ASSERTION_INVALID: { status: 400, hint: "The user assertion must be signed with a key in the tenant's JWKS, aud \"rootstock\", exp - iat ≤ 300 s, and a fresh jti." },
  E_FORBIDDEN: { status: 403, hint: "The caller has none of the target's scopes this request needs." },
  E_SCOPE_NOT_GRANTED: { status: 403, hint: "The app asked for this permission but the host has not granted it yet; see GET /v1/apps/{id}/auth-requests." },
  E_CONSENT_REQUIRED: { status: 403, hint: "Acting for a user offline needs the app's offline grant and the user's offline consent." },
  E_CHAIN_TOO_LONG: { status: 508, hint: "App-to-app calls are limited to 4 hops." },
  E_NOT_FOUND: { status: 404, hint: "No such tenant, app or path." },
  E_NO_DEPLOYMENT: { status: 503, hint: "The app has no active deployment; deploy a package first." },
  E_APP_SUSPENDED: { status: 503, hint: "The app was taken offline after repeated timeouts, limit errors or restarts it caused; it is retried after a cooldown (see retryAt), or fix and redeploy it, or resume it with DELETE /v1/apps/{id}/suspension." },
  E_CONFLICT: { status: 409, hint: "The resource changed since you read it: re-read and retry with the new revision or expected deployment." },
  E_MANIFEST_INVALID: { status: 422, hint: "Fix rootstock.json; the response lists each issue with its path." },
  E_PACKAGE_INVALID: { status: 422, hint: "The package digest does not match its content, or a required file is missing." },
  E_MIGRATION_FAILED: { status: 422, hint: "A migration failed; nothing was switched. Fix the migration (never edit one already applied) and deploy again." },
  E_MIGRATION_CHANGED: { status: 422, hint: "An applied migration was edited. Migrations only move forward: add a new file instead." },
  E_DEPLOY_CHECK_FAILED: { status: 422, hint: "The new deployment failed its smoke check (loading it, or its health handler); nothing was switched. See detail and the app's log, fix, and deploy again." },
  E_CANARY_FAILED: { status: 422, hint: "The canary served too many failed requests, or was aborted; the active deployment stayed. See the deployment's canary counts and the app's log." },
  E_SCHEMA_MISMATCH: { status: 409, hint: "The target package expects an older schema than the database has; pass allowSchemaMismatch to roll back anyway." },
  E_SECRET_MISSING: { status: 422, hint: "A required secret is not set; set it with PUT /v1/apps/{id}/secrets/{name} before deploying." },
  E_SQL_TX_UNSUPPORTED: { status: 400, hint: "Interactive transactions are not supported; put the statements in one db.batch([...]) and use conditional updates (UPDATE … WHERE version = ?)." },
  E_SQL: { status: 400, hint: "The SQL statement failed; detail.cause has SQLite's message." },
  E_QUOTA_EXCEEDED: { status: 507, hint: "The resource is over its quota; delete data or ask the host for a larger quota." },
  E_RATE_LIMITED: { status: 429, hint: "Too many requests for this app or tenant; retry after the Retry-After header." },
  E_LIMIT_EXCEEDED: { status: 503, hint: "The worker exceeded its CPU, memory or subrequest limit." },
  E_EGRESS_DENIED: { status: 403, hint: "Outbound fetch to this origin is not granted; add it to egress in rootstock.json and have the host grant it." },
  E_PAYLOAD_TOO_LARGE: { status: 413, hint: "The request body is over the tenant's limit." },
  E_UPGRADE_REQUIRED: { status: 426, hint: "The backend no longer supports this front-end version; the host should update the app." },
  E_UNSUPPORTED: { status: 501, hint: "The platform Rootstock runs on cannot do this; point-in-time restore needs Cloudflare, self-hosted deployments restore from backups." },
  E_REQUEST_INVALID: { status: 400, hint: "The request body or parameters are malformed; detail lists what is wrong." },
  E_INTERNAL: { status: 500, hint: "An internal error; the request id identifies it in the logs." },
} as const satisfies Record<string, { status: number; hint: string }>;

export type ErrorCode = keyof typeof ERRORS;

/** The JSON body of every error response. */
export interface ErrorBody {
  error: { code: ErrorCode; message: string; hint?: string; detail?: Record<string, unknown>; requestId?: string };
}

export class RootstockError extends Error {
  override readonly name = "RootstockError";
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }

  get status(): number {
    return ERRORS[this.code].status;
  }

  toBody(requestId?: string): ErrorBody {
    return { error: { code: this.code, message: this.message, hint: ERRORS[this.code].hint, detail: this.detail, requestId } };
  }

  /** The error as a response; E_RATE_LIMITED with detail.retryAfter (seconds) also sets Retry-After. */
  toResponse(requestId?: string): Response {
    const res = Response.json(this.toBody(requestId), { status: this.status });
    const retryAfter = this.detail?.retryAfter;
    if (this.code === "E_RATE_LIMITED" && typeof retryAfter === "number") res.headers.set("Retry-After", String(retryAfter));
    return res;
  }
}
