/**
 * Who is calling an app worker, as the gateway established it. Workers never see credentials,
 * only this object, and `scopes` is already the effective intersection: a worker checks
 * `scopes.includes(name)` and never computes intersections itself.
 */
export type PrincipalKind =
  /** The host backend acting as administrator. scopes = ["*"]. */
  | "host"
  /** An app backend acting with its own application permissions (cron, queue, or an explicit { as: "app" }). */
  | "app"
  /** A backend acting for a user: an app backend (appId set) or the host backend (appId absent). */
  | "user-delegated"
  /** A front end with a token the host issued: for a user (userId set) or anonymous (no userId). appId is the source app, if any. */
  | "client"
  /** No credentials at all: a request to a public path the app declared and the host allowed. scopes = []. */
  | "anonymous";

export interface Principal {
  tenantId: string;
  kind: PrincipalKind;
  /** On whose behalf or through which app: the acting app (app), the delegate backend (user-delegated), the source app (client). */
  appId?: string;
  userId?: string;
  /** Effective scopes on the target app, local names ("contacts.read"). ["*"] for host. */
  scopes: string[];
  grantId?: string;
  consentId?: string;
  /** Who vouches for a client's source app: a Graft host proxy, or the host's own declaration. */
  via?: "graft" | "direct";
  /** App ids an app-to-app request went through, earliest first. */
  chain?: string[];
  /** Non-authorization claims the host passed through (roles, org, locale…). The platform does not interpret them. */
  claims?: Record<string, unknown>;
  /**
   * The user's ceiling the gateway carries for delegated calls (client, user-delegated): full
   * permission names ("app:<appId>:<scope>", "app:<appId>:*", "host:<scope>", "*") and named
   * ceilings ("role:<name>", not expanded). An app checks `scopes`, never this.
   */
  ceiling?: string[];
  /** The app whose worker receives this principal: the gateway sets it on every request and event. */
  target?: string;
  /**
   * Scopes of the target (local names) that the target declares for this kind of principal but that
   * the gateway took away, and why: the user's ceiling, the grant of the app the request comes
   * through, or the user's consent. requireScope reports them; an app never needs to read this.
   */
  denied?: Record<string, AuthorizationReason>;
  requestId: string;
}

/**
 * Why a permission is missing: the host's ceiling for the user does not include it ("ceiling"), the
 * host has not granted it to the app the request comes through ("grant"), the user has not
 * consented to it for that app ("consent"), or the target does not offer it to this kind of caller
 * at all ("principal": its declaration's principals leave out a user, an anonymous client or an app
 * acting as itself; no decision of the host can give it).
 */
export type AuthorizationReason = "ceiling" | "grant" | "consent" | "principal";

/** Who a scope may be granted to, as an app declares it. */
export type ScopePrincipal = "user" | "app" | "host" | "anonymous";
