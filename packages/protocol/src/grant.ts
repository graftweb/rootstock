/**
 * A permission in a grant or consent. Resource prefixes:
 *   app:<appId>          access = that app's scope names
 *   host:<scope>         access = ["call"]
 *   infra:<type>:<name>  access = ["r"] | ["r", "w"]   (a shared resource: kv or blob)
 *   net:<origin>         access = ["fetch"]           (outbound network)
 *   public:<pathPrefix>  access = ["anonymous"]       (a public path of the app itself)
 *
 * Wildcards: access ["*"] is every scope of the resource; resource "app:*" is every app and
 * "host:*" every host scope (a host that trusts silently).
 */
export interface Permission {
  resource: string;
  access: string[];
}

/** What the host decided for an app. Rootstock records it; how the host decided is not its concern. */
export interface AppGrant {
  tenantId: string;
  appId: string;
  grantId: string;
  /** +1 on every change; writes use If-Match on it. */
  revision: number;
  /** Usable with the app's own identity (the manifest's auth.requests.app). */
  app: Permission[];
  /** The ceiling when the app acts for a user, from its front end or its backend delegating (the manifest's auth.requests.delegate). */
  delegate: Permission[];
  /** Whether the app may hold offline consents. */
  offline: boolean;
  /** Hash of the auth section the host approved; requests a newer version adds do not take effect until granted. */
  basedOnManifest?: string;
  note?: string;
  decidedBy?: string;
}

/** What a user agreed to for an app. Needed for offline use; optional otherwise (tenant policy). */
export interface UserConsent {
  tenantId: string;
  userId: string;
  appId: string;
  consentId: string;
  scopes: Permission[];
  offline: boolean;
  /** Epoch milliseconds. */
  expiresAt?: number;
}

/**
 * A named ceiling (a role): a set of full permission names that assertions refer to as
 * "role:<name>". The gateway expands it on every request, so a token stays small however many
 * permissions the role has, and changing the role applies to tokens already issued.
 */
export interface NamedCeiling {
  name: string;
  /** Full permission names, space separated, normalized. */
  scope: string;
  /** Epoch milliseconds. */
  updatedAt: number;
}

/** PUT /v1/ceilings/{name}: full permission names, space separated ("app:<appId>:<scope>", "host:<scope>", "*"). */
export interface NamedCeilingInput {
  scope: string;
}

export interface TenantAuthPolicy {
  /** Lifetime of access tokens. Default 300. */
  accessTokenTtlSeconds: number;
  /** Accept clients whose source app the host declared itself (via "direct"). */
  allowDirectClients: boolean;
  /** Accept clients without a source app. */
  allowClientsWithoutApp: boolean;
  /** Accept client tokens without a user (hosts without users, or public APIs). */
  allowAnonymousClients: boolean;
  /** Intersect online client requests with the user's consent too. */
  requireConsentForClient: boolean;
  /**
   * Intersect every online delegation across resources with the user's consent for the app it goes
   * through: a client of another app (as requireConsentForClient), an app backend calling another
   * app for the user, and every call to the host (env.RS.host()) for the user. An app reaching its
   * own scopes needs no consent. Default false.
   */
  requireConsentForDelegation: boolean;
  /** Default lifetime of offline consents without expiresAt, in days. Default 90. */
  offlineConsentMaxDays: number;
}

export const DEFAULT_TENANT_AUTH_POLICY: TenantAuthPolicy = {
  accessTokenTtlSeconds: 300,
  allowDirectClients: true,
  allowClientsWithoutApp: true,
  allowAnonymousClients: false,
  requireConsentForClient: false,
  requireConsentForDelegation: false,
  offlineConsentMaxDays: 90,
};
