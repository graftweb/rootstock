# Identity and authorization

Rootstock keeps no accounts. The host backend is the only source of identity: it signs who the user is, and it records what it decided apps may do. Rootstock turns both into one thing a worker can trust, `ctx.principal`, at its gateway, on every request.

## Principals

| `kind` | Who | `appId` | `userId` | Scopes |
|---|---|---|---|---|
| `host` | the host backend, with an admin JWT | — | — | `["*"]` |
| `app` | an app's backend with its own permissions: cron, queues, `env.RS.app(x, { as: "app" })` | the acting app | — | its grant's `app` on the target |
| `user-delegated` | a backend acting for a user: the host backend (with a token for the user), or an app's backend (propagating a user's request, or `env.RS.asUser`) | the acting app; none for the host backend | the user | see below |
| `client` | a front end with a token: the app's own front end, another app's, the host page's | the source app, if any | the user; none for an anonymous client | see below |
| `anonymous` | no credentials, on a public path the app declared and the host granted | — | — | `[]` |

`principal.scopes` is always the final answer, local to the app being called (`"notes.read"`). A worker checks `scopes.includes(name)`; it never computes intersections itself. `principal.claims` is what the host passed through (roles, organization, locale); Rootstock does not interpret it, and the app may use it for decisions finer than scopes.

## Scopes

An app declares what it offers in `rootstock.json`:

```json
"auth": {
  "scopes": {
    "contacts.read":  { "description": "Read contacts" },
    "contacts.write": { "description": "Change contacts", "principals": ["user"] },
    "admin.reindex":  { "description": "Rebuild the index", "principals": ["app", "host"] },
    "status.read":    { "description": "Service status", "principals": ["user", "anonymous"] }
  }
}
```

`principals` says who a scope may ever go to; the default is `["user", "app"]`. A scope only for `user` can never be used by an app with its own identity, however broad its grant: an administrator's one decision cannot let an app act for users without them. An app that declares no scopes can be reached only with admin credentials and on its public paths.

Names elsewhere are full: `app:<appId>:<scope>`, `app:<appId>:*`, `host:<scope>`, `host:*`, and `*` for everything. A ceiling may also name a set of them defined in advance, `role:<name>` ([Named ceilings](#named-ceilings-and-token-size)).

## Effective scopes

The gateway computes, in this order:

1. the target's declared scopes for the principal type (`user`, `anonymous` or `app`);
2. ∩ the user's ceiling: the `scope` the host signed in its assertion (not for `app`);
3. ∩ the source or acting app's grant: `delegate` when it acts for a user, `app` when it acts as itself. An app reaching its own backend needs no grant for its own scopes;
4. ∩ the user's consent for the source or acting app, when one is required: always for offline use; for clients when the tenant's policy sets `requireConsentForClient` or `requireConsentForDelegation` and the source app is not the target; for an app calling another app, or the host, for the user when it sets `requireConsentForDelegation` (see [Consent for delegation](#consent-for-delegation)).

Steps 3 and 4 read the grant and the consent at the time of the request, not when the token was issued: changing or deleting them applies to live tokens at once. When nothing is left the request fails with an [authorization error](#when-a-permission-is-missing).

| Request | Effective scopes on target `t` |
|---|---|
| `t`'s own front end, user `u` | declared(t, user) ∩ ceiling(u) |
| front end of app `a`, user `u` | declared(t, user) ∩ ceiling(u) ∩ grant(a).delegate |
| host page or a front end without a source app | declared(t, user) ∩ ceiling(u) |
| anonymous client through `a` | declared(t, anonymous) ∩ ceiling ∩ grant(a).delegate |
| host backend for user `u` | declared(t, user) ∩ ceiling(u) |
| app `a` as itself | declared(t, app) ∩ grant(a).app |
| app `a` for user `u`, propagating | declared(t, user) ∩ ceiling(u) ∩ grant(a).delegate (∩ consent(u, a) with `requireConsentForDelegation`) |
| app `a` for user `u`, offline | declared(t, user) ∩ consent(u, a) ∩ grant(a).delegate |

## When a permission is missing

Every refusal for a missing permission says which permissions, for whom, and why, so that a host can ask the right party. The code follows the reason, and `detail` has the same shape (`AuthorizationDenied` of `@graftweb/rootstock-protocol`) whoever refuses: the gateway, `env.RS.app()` or the target's `requireScope`.

| `detail.reason` | Code | Missing | Who can fix it |
|---|---|---|---|
| `ceiling` | `E_FORBIDDEN` | the host's ceiling for the user does not include it | the host (the user's role) |
| `grant` | `E_SCOPE_NOT_GRANTED` | the grant of the app the request comes through does not include it | an administrator (`PUT /v1/apps/{id}/grant`) |
| `consent` | `E_CONSENT_REQUIRED` | the user has not consented to it for that app | the user (`PUT /v1/users/{userId}/consents/{appId}`) |
| `principal` | `E_FORBIDDEN` | the target does not offer it to this kind of caller (`detail.principal`: `user`, `anonymous` or `app`): its declaration's `principals` leave this kind out, or it declares no such scope | the app's developer (`auth.scopes` in `rootstock.json`); no grant or consent can give it |

```json
{ "error": { "code": "E_CONSENT_REQUIRED", "detail": { "permissions": ["app:com.acme.mail:send"], "appId": "com.acme.crm", "userId": "u1", "reason": "consent" } } }
```

- `permissions` are full names (`app:<appId>:<scope>`), so an app that called another app can tell whose scope is missing; `appId` is the app the request comes through (the source app of a client, the calling app of an App → App call); `userId` the user, when there is one.
- When the missing permissions have several reasons, one is reported, always in the same order: the consent first (the user can give it on the spot; after the host asks and retries, the next refusal names a grant or the ceiling), then the grant, then the ceiling, then the kind of caller (`AUTHORIZATION_REASON_ORDER`). `permissions` lists that reason's permissions. When nothing is left at the gateway and nothing was taken away, the target offers this kind of caller no scope: `reason: "principal"`, with `permissions` the scopes it offers other kinds (empty when it declares none). `E_SCOPE_NOT_GRANTED` also has `notGranted` (local names).
- `requireScope(ctx, ...scopes)` in the worker knows why the gateway took a scope away (`principal.denied`): it throws the same code and `detail` (plus `missing`, local names), choosing the reason in the same order as the gateway. A missing scope the gateway did not take away is one the target does not offer this kind of caller: `reason: "principal"`.
- An offline call (`env.RS.asUser`) without the app's offline grant or the user's valid offline consent is `E_CONSENT_REQUIRED` with `reason` `grant` or `consent`, `offline: true`, and `permissions` the app's delegable grant. This is the one place where the code does not follow the reason: a missing offline grant stays `E_CONSENT_REQUIRED`, as it was before `reason` existed; read `detail.reason` to tell the two apart.
- A host token (`env.RS.host()`) is issued even when no host scope is left, unless it is the user's consent that took them all (`requireConsentForDelegation`): that is `E_CONSENT_REQUIRED` with `host:<scope>` permissions. Its `denied` claim, `HostCall.denied` of `createHostVerifier`, gives the host scopes the call lost and why, so the host can answer with the same kind of error.
- An error from an App → App call reaches the calling app as the response of `env.RS.app(id).fetch()`; an app that wants its user to resolve it passes the body on to its front end.

## Tokens

The host signs a **user assertion** (EdDSA or ES256, a kid of its registered keys) and exchanges it at `POST /v1/token` (RFC 8693) for a Rootstock **access token**:

| Assertion claim | |
|---|---|
| `iss` | the tenant's registered issuer |
| `aud` | `"rootstock"` (or the gateway URL) |
| `sub` | the user id, opaque to Rootstock; absent for an anonymous client |
| `iat`, `exp` | at most 300 s apart; Rootstock allows 60 s of clock skew |
| `jti` | used once |
| `scope` | the user's ceiling, space separated: full names, the target's bare scope names, `role:<name>` (at most 32), or `*`; at most 16 KiB |
| `azp` | the source app |
| `via` | `"graft"` when a Graft host proxy vouches for `azp`, `"direct"` otherwise. Absent, with no `azp` and a `sub`: the host backend itself acts for the user |
| `target` | optional: binds the assertion to one target app |
| `claims` | passed to the app as `principal.claims` |

The access token is a JWT (`typ: "at+jwt"`) for one app (`aud: "app:<appId>"`) of one tenant, five minutes by default (`policy.accessTokenTtlSeconds`, 30 s to one hour). Rootstock does not issue refresh tokens: a front end asks the host for a new token, which is one signature and one request.

## Named ceilings and token size

The token carries the ceiling, and every request carries the token. A host that writes a user's ceiling out in full for dozens of apps gets large tokens: about 4/3 of the scope plus 450 bytes, so 300 entries make an 8.8 KB token, over the 8 KB per header that nginx allows by default ([Operations](operations.md#reverse-proxy-and-tls-self-hosted)). Rootstock refuses an assertion whose `scope` is over 16 KiB (`E_ASSERTION_INVALID`, `detail.limit`), and an exchange's narrowing over the same (`E_REQUEST_INVALID`).

Instead, define the role once and sign its name:

```http
PUT /v1/ceilings/sales
{ "scope": "app:com.acme.crm:* app:com.acme.mail:send host:profile.read" }
```

and an assertion with `"scope": "role:sales"` (alongside other entries if needed). The token keeps `role:sales` as it is, and the gateway expands it on every request, with the tenant's other authorization state, so:

- a token stays under 1 KB however many permissions the role has;
- changing or deleting the role applies to live tokens within `ROOTSTOCK_AUTH_CACHE_MS`, as a grant does. A deleted role allows nothing;
- `principal.ceiling` shows `role:sales`, not its entries.

A named ceiling lists full names only (no bare scope names, no other `role:`), at most 16 KiB; an assertion may name at most 32; a tenant may define 1000. An assertion that names one that does not exist is refused (`E_ASSERTION_INVALID`, `detail.ceilings`). An exchange that narrows the scope (`narrow` in `createTokenClient`) intersects with the role's entries, and that token carries the result in full. The host library has `listCeilings`, `getCeiling`, `putCeiling` and `deleteCeiling`; each write is audited (`ceiling.put`, `ceiling.delete`).

## Sources: who vouches for the app

`principal.appId` of a client is only as good as whoever signed it. With Graft, the host page's proxy takes it from the router's `ctx.caller`, which an app cannot forge, and the host backend signs it with `via: "graft"`. Without Graft, the host may still declare it (`via: "direct"`), or leave it out. Rootstock never uses `Origin` or `Referer` for authorization. A tenant can refuse the weaker kinds:

| Policy | Default | |
|---|---|---|
| `allowDirectClients` | `true` | accept `via: "direct"` |
| `allowClientsWithoutApp` | `true` | accept clients with no `azp` |
| `allowAnonymousClients` | `false` | accept client tokens with no `sub` (hosts without users, public APIs) |
| `requireConsentForClient` | `false` | intersect clients through another app with the user's consent |
| `requireConsentForDelegation` | `false` | intersect every online delegation across resources with the user's consent ([Consent for delegation](#consent-for-delegation)) |
| `offlineConsentMaxDays` | `90` | lifetime of offline consents without `expiresAt` |
| `accessTokenTtlSeconds` | `300` | seconds |

## App to app

Inside a worker, `env.RS.app("com.acme.mail").fetch(…)` calls another app's backend through the gateway, which computes the principal the target sees:

- **While handling a user's request, the user's delegation propagates by default**: the target sees `user-delegated` with the same user and `appId` set to the caller, within the user's ceiling and the caller's `delegate` grant. An app cannot turn a user's request into more than the user may do.
- `{ as: "app" }` uses the caller's own `app` instead. It is explicit on purpose: using an app's own, broader rights on behalf of someone is the confused-deputy mistake.
- In cron and queue handlers, and in requests from the host or anonymous callers, there is no user to propagate: the caller acts as itself.
- `principal.chain` lists the apps a request went through, earliest first; a chain longer than four fails with `E_CHAIN_TOO_LONG`.

`env.RS.host().fetch(…)` calls the host backend the same way, with a token `aud: "host"` whose scopes are the host scopes the host declared, the grant allows (`host:<scope>`) and, for a user, the ceiling allows.

## Consent for delegation

By default a user's ceiling and the app's grant decide what an app may do for the user online: the host signed the assertion while the user was there, and that is its decision. A host that wants the user's own say on every use of their rights across resources sets the tenant policy `requireConsentForDelegation: true`. Then, for a user:

- a client of app `a` on another app's backend (as with `requireConsentForClient`),
- app `a`'s backend calling another app (`env.RS.app(id)`, propagating the user),
- app `a`'s backend calling the host (`env.RS.host()`, propagating the user)

get only what the user's consent for `a` also allows (`PUT /v1/users/{userId}/consents/{appId}`; `offline: false` is enough). An app on its own scopes, an app acting as itself (`{ as: "app" }`), anonymous callers and offline calls (which need an offline consent anyway) are not affected. A consent past its `expiresAt` counts as none. What the consent lacks is refused with `E_CONSENT_REQUIRED` and `detail.reason: "consent"` ([When a permission is missing](#when-a-permission-is-missing)), so the host can ask the user, record the consent and retry. Consents are read at each request, so recording or deleting one applies to live tokens within `ROOTSTOCK_AUTH_CACHE_MS`.

## Offline

An app acts for a user who is not there — a nightly sync, a reminder — with `env.RS.asUser(userId).app(…)`. It needs all of:

- the app's grant with `offline: true`;
- the user's consent for the app with `offline: true`, recorded by the host (`PUT /v1/users/{userId}/consents/{appId}`), not expired, and not older than the user's last revocation.

The consent's permissions are the ceiling. No credential ever leaves Rootstock: there is no refresh token for an app to keep, and deleting the consent ends it.

**When the user's role changes, so must the offline consent.** Online, every request carries the ceiling the host signs now. Offline there is no assertion: the consent recorded earlier is the ceiling. A user moved to another department or demoted would otherwise go on being acted for with the old rights. So when you change a user's roles, do one of these:

- rewrite the consent within the new rights (`PUT /v1/users/{userId}/consents/{appId}`), or delete it;
- or call `POST /v1/users/{userId}/ceiling-changed` (`admin.markCeilingChanged(userId)`). Every offline consent of the user recorded before then answers `E_CONSENT_REQUIRED` (`reason: "consent"`, `offline: true`) until you record it again, for example after asking the user. The user's online tokens are not affected. It applies within `ROOTSTOCK_AUTH_CACHE_MS`.

## Public paths and anonymous callers

Webhooks and public APIs have no user and no host token. An app lists path prefixes in `auth.public`; the host grants each one (`{ resource: "public:/webhooks/", access: ["anonymous"] }` in `app`). Requests without credentials under a granted prefix get `kind: "anonymous"` and no scopes; the app checks a webhook's signature itself, with a secret. A prefix ending in `/` matches by string; otherwise by path segment (`/status` matches `/status` and `/status/x`, not `/statusx`).

## Revocation

| What | Takes effect |
|---|---|
| deleting or changing a grant | for every token, within `ROOTSTOCK_AUTH_CACHE_MS` (default 2 s) |
| deleting a consent | on offline calls, and on online ones the policy makes need it, within the same window |
| `POST /v1/users/{userId}/revoke` | the user's tokens issued, and offline consents recorded, before `before` (default now), within the same window |
| `POST /v1/users/{userId}/revoke` with `apps` | the same, only for the apps named: the user's tokens for them or through them (`azp`), and their offline consents. Other apps keep working, and calls from other apps to them for the user follow those apps' grants and consents |
| removing a key from the tenant's JWKS | new assertions with it fail; tokens already issued live out their five minutes |
| Rootstock's own signing keys | rotate every 30 days; the previous key stays published, so tokens in flight still verify |

Requests reuse what an isolate read of the tenant's grants, consents, revocations and policy for up to `ROOTSTOCK_AUTH_CACHE_MS`. That way a request does not wait for the tenant's state. Token exchange always reads fresh, so a revoked user cannot get a new token.
