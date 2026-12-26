# Identity and authorization

Rootstock keeps no accounts. The host backend is the only source of identity: it signs who the user is, and it records what it decided apps may do. Rootstock turns both into one thing a worker can trust, `ctx.principal`, at its gateway, on every request.

## Principals

| `kind` | Who | `appId` | `userId` | Scopes |
|---|---|---|---|---|
| `host` | the host backend, with an admin JWT | — | — | `["*"]` |
| `app` | an app's backend with its own permissions: cron, queues, `env.RS.app(x, { as: "app" })` | the acting app | — | its grant's `appPermissions` on the target |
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

Names elsewhere are full: `app:<appId>:<scope>`, `app:<appId>:*`, `host:<scope>`, `host:*`, and `*` for everything.

## Effective scopes

The gateway computes, in this order:

1. the target's declared scopes for the principal type (`user`, `anonymous` or `app`);
2. ∩ the user's ceiling: the `scope` the host signed in its assertion (not for `app`);
3. ∩ the source or acting app's grant: `delegable` when it acts for a user, `appPermissions` when it acts as itself. An app reaching its own backend needs no grant for its own scopes;
4. ∩ the user's consent, when one is required: always for offline use; for clients too when the tenant's policy sets `requireConsentForClient` and the source app is not the target.

Steps 3 and 4 read the grant and the consent at the time of the request, not when the token was issued: changing or deleting them applies to live tokens at once. When nothing is left the request fails: `E_SCOPE_NOT_GRANTED` if the user's ceiling allowed something that the app's grant did not, `E_FORBIDDEN` otherwise.

| Request | Effective scopes on target `t` |
|---|---|
| `t`'s own front end, user `u` | declared(t, user) ∩ ceiling(u) |
| front end of app `a`, user `u` | declared(t, user) ∩ ceiling(u) ∩ grant(a).delegable |
| host page or a front end without a source app | declared(t, user) ∩ ceiling(u) |
| anonymous client through `a` | declared(t, anonymous) ∩ ceiling ∩ grant(a).delegable |
| host backend for user `u` | declared(t, user) ∩ ceiling(u) |
| app `a` as itself | declared(t, app) ∩ grant(a).appPermissions |
| app `a` for user `u`, propagating | declared(t, user) ∩ ceiling(u) ∩ grant(a).delegable |
| app `a` for user `u`, offline | declared(t, user) ∩ consent(u, a) ∩ grant(a).delegable |

## Tokens

The host signs a **user assertion** (EdDSA or ES256, a kid of its registered keys) and exchanges it at `POST /v1/token` (RFC 8693) for a Rootstock **access token**:

| Assertion claim | |
|---|---|
| `iss` | the tenant's registered issuer |
| `aud` | `"rootstock"` (or the gateway URL) |
| `sub` | the user id, opaque to Rootstock; absent for an anonymous client |
| `iat`, `exp` | at most 300 s apart; Rootstock allows 60 s of clock skew |
| `jti` | used once |
| `scope` | the user's ceiling, space separated: full names, the target's bare scope names, or `*` |
| `azp` | the source app |
| `via` | `"graft"` when a Graft host proxy vouches for `azp`, `"direct"` otherwise. Absent, with no `azp` and a `sub`: the host backend itself acts for the user |
| `target` | optional: binds the assertion to one target app |
| `claims` | passed to the app as `principal.claims` |

The access token is a JWT (`typ: "at+jwt"`) for one app (`aud: "app:<appId>"`) of one tenant, five minutes by default (`policy.accessTokenTtl`, 30 s to one hour). Rootstock does not issue refresh tokens: a front end asks the host for a new token, which is one signature and one request.

## Sources: who vouches for the app

`principal.appId` of a client is only as good as whoever signed it. With Graft, the host page's proxy takes it from the router's `ctx.caller`, which an app cannot forge, and the host backend signs it with `via: "graft"`. Without Graft, the host may still declare it (`via: "direct"`), or leave it out. Rootstock never uses `Origin` or `Referer` for authorization. A tenant can refuse the weaker kinds:

| Policy | Default | |
|---|---|---|
| `allowDirectClients` | `true` | accept `via: "direct"` |
| `allowClientsWithoutApp` | `true` | accept clients with no `azp` |
| `allowAnonymousClients` | `false` | accept client tokens with no `sub` (hosts without users, public APIs) |
| `requireConsentForClient` | `false` | intersect clients through another app with the user's consent |
| `offlineConsentMaxDays` | `90` | lifetime of offline consents without `expiresAt` |
| `accessTokenTtl` | `300` | seconds |

## App to app

Inside a worker, `env.RS.app("com.acme.mail").fetch(…)` calls another app's backend through the gateway, which computes the principal the target sees:

- **While handling a user's request, the user's delegation propagates by default**: the target sees `user-delegated` with the same user and `appId` set to the caller, within the user's ceiling and the caller's `delegable` grant. An app cannot turn a user's request into more than the user may do.
- `{ as: "app" }` uses the caller's own `appPermissions` instead. It is explicit on purpose: using an app's own, broader rights on behalf of someone is the confused-deputy mistake.
- In cron and queue handlers, and in requests from the host or anonymous callers, there is no user to propagate: the caller acts as itself.
- `principal.chain` lists the apps a request went through, earliest first; a chain longer than four fails with `E_CHAIN_TOO_LONG`.

`env.RS.host().fetch(…)` calls the host backend the same way, with a token `aud: "host"` whose scopes are the host scopes the host declared, the grant allows (`host:<scope>`) and, for a user, the ceiling allows.

## Offline

An app acts for a user who is not there — a nightly sync, a reminder — with `env.RS.asUser(userId).app(…)`. It needs all of:

- the app's grant with `offline: true`;
- the user's consent for the app with `offline: true`, recorded by the host (`PUT /v1/users/{userId}/consents/{appId}`), not expired, and not older than the user's last revocation.

The consent's permissions are the ceiling. No credential ever leaves Rootstock: there is no refresh token for an app to keep, and deleting the consent ends it.

## Public paths and anonymous callers

Webhooks and public APIs have no user and no host token. An app lists path prefixes in `auth.public`; the host grants each one (`{ resource: "public:/webhooks/", access: ["anonymous"] }` in `appPermissions`). Requests without credentials under a granted prefix get `kind: "anonymous"` and no scopes; the app checks a webhook's signature itself, with a secret. A prefix ending in `/` matches by string; otherwise by path segment (`/status` matches `/status` and `/status/x`, not `/statusx`).

## Revocation

| What | Takes effect |
|---|---|
| deleting or changing a grant | for every token, within `ROOTSTOCK_AUTH_CACHE_MS` (default 2 s) |
| deleting a consent | on offline calls, within the same window |
| `POST /v1/users/{userId}/revoke` | the user's tokens issued, and offline consents recorded, before `before` (default now), within the same window |
| removing a key from the tenant's JWKS | new assertions with it fail; tokens already issued live out their five minutes |
| Rootstock's own signing keys | rotate every 30 days; the previous key stays published, so tokens in flight still verify |

Requests reuse what an isolate read of the tenant's grants, consents, revocations and policy for up to `ROOTSTOCK_AUTH_CACHE_MS`. That way a request does not wait for the tenant's state. Token exchange always reads fresh, so a revoked user cannot get a new token.
