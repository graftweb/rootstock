# Key rotation and revocation

Every credential Rootstock accepts can be replaced without downtime, and every one has a way to stop what it already allowed. This page is the runbook: what to do routinely, and what to do when a key has leaked.

| Credential | Held by | Signs or opens | Lifetime of what it signs |
|---|---|---|---|
| Host signing key | the host backend (secret store or KMS) | assertions (`POST /v1/token`) and admin JWTs | five minutes at most (`exp − iat ≤ 300 s`), one use each |
| Static admin key | the host, or a developer | the admin API (`/v1`) of one tenant, nothing else | until its expiry, if it has one |
| Operator key | whoever runs the deployment | the operator API (`/v1/tenants`) | until it is changed |
| Rootstock signing keys | Rootstock, sealed with the KEK | access tokens | `policy.accessTokenTtlSeconds` (five minutes by default, an hour at most) |
| `ROOTSTOCK_KEK` | the operator | seals secrets and Rootstock's private keys at rest | — |

Rootstock accepts assertions and admin JWTs up to 60 s before their `iat` and after their `exp` (clock skew), so a JWT signed with a key may still be accepted up to six minutes after it was signed.

## Host signing key

### Routine rotation

With a `jwksUri` the host rotates on its own:

1. Generate the new key (`generateSigningKey()`; its `kid` is new) and publish both keys at the `jwksUri`.
2. Start signing assertions and admin JWTs with the new key. Rootstock caches the JWKS for five minutes, but a `kid` it does not know makes it refetch (at most every 30 s per isolate), so the new key works as soon as it is published.
3. Once the last JWT signed with the old key is past its `exp` plus a minute (six minutes after the switch at most), remove the old key from the JWKS. Rootstock stops accepting it when its cached copy expires, within five minutes.

With keys inline in the registration (`jwks`), the operator makes the same two changes: `putTenant` with the old and the new key (same `issuer`), the host switches, then `putTenant` with the new key only. Each change applies to requests within seconds.

Access tokens and offline consents do not depend on the host key: tokens already issued stay valid until they expire, and offline consents keep working.

### A leaked host signing key

Whoever has the key can act as the host of the tenant until it is gone: exchange tokens for any user, and call the admin API.

1. **Remove the key.** Inline `jwks`: the operator `putTenant`s without it, effective at once. `jwksUri`: publish the JWKS without it; Rootstock may keep a cached copy for up to five minutes. To cut that short, the operator can register the new key inline (`jwks` instead of `jwksUri`), then switch back once the cache has expired.
2. **Find what it did.** Admin calls made with it are in the audit log with `actor: { kind: "tenant-key", kid }`: `admin.listAudit({ ... })`, and look at deployments, grants, consents and secrets in particular. Undo what you did not do (`rollback`, `putGrant` / `deleteGrant`, `deleteConsent`, `putSecret` with a new value).
3. **Revoke tokens.** `admin.revokeUser(userId)` ends the user's tokens issued before now and the offline consents recorded before now; do it for every user the key may have acted for (every user, if you cannot tell). Tokens of apps and anonymous clients expire on their own within `policy.accessTokenTtlSeconds`; `deleteGrant(appId)` stops an app at once.

## Static admin keys

`ROOTSTOCK_ADMIN_KEYS` holds `tenant:key` or `tenant:key:expiry` pairs, comma separated. The expiry is an ISO 8601 date (`2027-01-01`, midnight UTC) or date-time with a zone (`2027-01-01T12:00:00Z`); from then on the key is refused with `E_UNAUTHENTICATED` ("the admin key has expired"), and a pair whose expiry does not parse is never accepted. A static key opens `/v1` only: on an app's paths the host sends an admin JWT or an access token.

To rotate: add a second pair for the same tenant, restart `rootstock serve` (or update the secret on Cloudflare), move every client (`rootstock deploy --key`, `createAdminClient({ apiKey })`, CI) to the new key, then remove the old pair. Giving every key an expiry makes forgetting the last step harmless. For a leaked key, remove its pair first, then review the audit log for `actor: { kind: "admin-key" }` as above. Outside development, prefer the host signing key: nothing long-lived travels with each call.

## Operator key

`ROOTSTOCK_OPERATOR_KEY` is one value: change it and restart (or update the secret on Cloudflare). Operator calls in between fail with `E_UNAUTHENTICATED`; nothing else is affected. If it leaked, also check the tenant registrations in each tenant's audit log (`actor: { kind: "operator" }`): a changed `jwks`, `jwksUri` or `issuer` hands the tenant to someone else.

## Rootstock signing keys

Rootstock rotates them itself: a new Ed25519 key signs from 30 days after the previous one was made, and the old key stays published at `/.well-known/jwks.json` for one more rotation, so tokens signed with it verify until they expire. Host backends that verify Rootstock's tokens (`createHostVerifier`) cache that JWKS for five minutes and refetch on a `kid` they do not know. There is nothing to do routinely, and no manual rotation.

## The KEK

`ROOTSTOCK_KEK` cannot be rotated in place in this release: secrets and Rootstock's private keys sealed with it cannot be opened with another one, so a changed KEK makes every secret and the signing keys unreadable. Keep it with the same care as the data itself; the KEK alone opens nothing, the KEK with a copy of the data directory (or the Durable Objects' storage) opens every secret.

Next: [Security model](security.md) for the trust boundaries these keys sit on.
