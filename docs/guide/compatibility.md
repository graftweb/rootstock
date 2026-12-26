# Compatibility

This page says what Rootstock promises to keep working from 1.0.0 on, what counts as a breaking change, and how something is deprecated and removed. It covers the npm packages, the HTTP protocol between hosts, apps and the gateway, the manifest and package format, and the data a deployment stores.

Before 1.0.0, minor releases may break any of this; each release's notes say how to upgrade. 0.2.0 does: it renames error codes and fields to the names 1.x keeps ([Renamed for 1.0](upgrading.md#renamed-for-10)). Among them, the error codes that bindings throw change for apps that are already deployed, as soon as the platform is upgraded.

## Versions

All published packages share one version and are released together (see [the release process](../contributing/release.md)): `@graftweb/rootstock-protocol`, `@graftweb/rootstock-host`, `@graftweb/rootstock`, `@graftweb/rootstock-server`, `@graftweb/rootstock-graft` and `@graftweb/rootstock-cli`. The version follows [semantic versioning](https://semver.org):

| Release | May contain |
|---|---|
| Patch (1.0.x) | Fixes that keep every documented behaviour. A behaviour that contradicts the documentation is a bug, and fixing it is a patch. |
| Minor (1.x.0) | New things: new exports, optional fields, endpoints, error codes, manifest fields and binding methods. Deprecations. |
| Major (x.0.0) | Removals and other breaking changes, each listed in the release notes with how to upgrade. |

The packages depend on each other with `^X.Y.Z`, so one project resolves one copy of each. Install them at the same version. The platform (`@graftweb/rootstock-server`, and the `rootstock serve`/`dev` commands that run it) supports SDK, host-library and CLI versions of the same major. A client with a newer minor than the platform can use only what that platform version already has.

## What is public

The public API is exactly the following:

- **TypeScript**: what each package's `exports` entry points export, as recorded in [`api/`](../../api). Modules reached by another path (`dist/…` deep imports) are internal. `@graftweb/rootstock-server`'s root module exports the Durable Object classes and entrypoints that the Cloudflare and workerd configurations bind. Their names are public (see [Stored data](#stored-data)); their methods are not, and change in any release.
- **HTTP**: the admin API (`/v1/…`), the operator API (`/v1/tenants/…`), token exchange (`POST /v1/token`), `/.well-known/jwks.json`, the app gateway (`<gateway>/<tenant>/<appId>/<path>`), their request and response bodies, status codes, headers and error codes ([Error codes](errors.md)). The route table and types are in `@graftweb/rootstock-protocol`.
- **Tokens and headers**: user assertions and admin JWTs as hosts sign them, access tokens as clients present them (their claims are not an API: read them only through the library), the `Rootstock-Principal` header a worker receives, `Rootstock-Request-Id`, webhook signatures.
- **The manifest** (`rootstock.json`, `"rootstock": 1`) and its JSON Schema (`@graftweb/rootstock-protocol/schema/rootstock.v1.json`), the package format (`.rootstock`: files, digest, migration names) and the data export (`GET /v1/apps/{id}/export`, `format: 1`).
- **Worker runtime**: the binding interfaces (SQL, blob, KV, queue), `env.RS`, the event shapes (`scheduled`, `queue`, `health`), and the limits a manifest can set.
- **Graft integration**: the host methods `rootstock.fetch` and `rootstock.token` and what travels through them, so that a host and its apps can update `@graftweb/rootstock-graft` separately within a major.
- **CLI**: commands, flags, exit codes, and the files the CLI reads and writes. Human-readable output is not public; `--json` output is.

Not public: log message texts, error `message` and `hint` texts (match on `code`), the order of keys and list items where no order is documented, timings, anything marked `@internal`, and the conformance suite's own code.

## What is a breaking change

Each of these needs a major release:

- **TypeScript**: removing or renaming an export, a parameter, a property or a method; making an optional parameter or input property required; narrowing what a function accepts or widening what it returns, for example adding a member to a union that callers receive. Adding optional input properties and new exports is not breaking. Neither is adding members to a type that only Rootstock implements and callers only read.
- **HTTP**: removing or renaming an endpoint, a field or a query parameter; changing a field's type or unit; making an optional request field required; changing the status code of a response or an error; removing an error code; changing what an existing request does when it succeeds. Adding endpoints, optional request fields, response fields, headers and error codes is not breaking. Every list is answered as a page (`{ items, cursor? }`), so a list that gains paging, or a page that gains a field, keeps its shape. **Clients must ignore response fields they do not know, and must handle an unknown error code by its HTTP status.**
- **Manifest v1**: rejecting a manifest that a 1.x platform accepts, or changing what a field means. A minor release may add optional fields. The schema rejects unknown fields (`additionalProperties: false`), so a manifest that uses a new field needs a platform at least as new as that field, and the release notes say which version that is. Anything incompatible gets `"rootstock": 2`, and the platform keeps accepting `1` for the whole of the next major.
- **Packages and exports**: a 1.x platform deploys every package a 1.x CLI built, and reads every export file a 1.x platform wrote.
- **Worker runtime**: removing a binding method or event field, or changing the semantics of a documented behaviour. The `compatibilityDate` in the manifest pins the underlying workerd semantics. Rootstock never changes the runtime behaviour for an existing `compatibilityDate`.
- **Tokens**: rejecting an assertion or admin JWT that a 1.x platform accepted, or a webhook signature scheme that a 1.x library verified.

Security fixes are the exception. When keeping a behaviour would leave a vulnerability open (for example, accepting a token that should have been rejected), a patch or minor release may change it. The release notes then say so plainly and explain what a caller that relied on it must do.

## Deprecation

Something is removed only after it has been deprecated:

1. In a minor release, mark it: `@deprecated` in its TypeScript doc comment, with what to use instead; for HTTP, a note in the route table and in the guide, and a `Deprecation` header on responses where that is practical. The replacement ships in the same release or earlier.
2. The release notes list every new deprecation under its own heading.
3. It keeps working for the rest of the major, with at least one more minor release before the next major.
4. The next major removes it, and its release notes say how to upgrade.

Deprecated error codes, fields and manifest fields keep their meaning until they are removed. Nothing is reused with a different meaning, not even after removal.

## Stored data

A deployment's data must survive every upgrade of the platform within a major, and the upgrade from one major to the next:

- **Upgrades only move forward, by themselves.** A new platform version reads the data the previous one wrote. Where it changes the layout, it migrates the data in place, on access or in the background, without downtime and without an operator step. The design document describes each migration. Downgrading the platform to an earlier minor after its data was migrated is not supported. Downgrading to an earlier patch of the same minor is supported.
- **Durable Object class names are permanent.** On Cloudflare a class name is the identity of its storage. Classes are only added. A rename or removal ships only as an appended migration in `wrangler.jsonc`, and only in a major release. Deployed migration entries are never edited.
- **Apps' own data is theirs.** Rootstock never rewrites rows of an app's SQL database, keys of its KV namespaces, or objects of its blob stores. App migrations run only when the app deploys them. Rootstock's own tables in an app's database (the record of applied migrations) keep their meaning.
- **Identifiers stay valid.** Tenant ids, app ids, deployment ids, package digests, queue message ids and revisions keep their format and meaning. A `ROOTSTOCK_URL` change still invalidates access tokens (the URL is their issuer); that is configuration, not an upgrade.
- **Every upgrade is checked.** [Upgrading](upgrading.md) says what changes for a deployment from one release to the next. Before a release, the upgrade drill in `packages/conformance` seeds a deployment with the previous release, upgrades it, and verifies that the data, grants, deployments and queues are intact.

## Checking the public API

`api/<package>.api.md` is a snapshot of every package's public TypeScript API, generated from the built declarations (and, for the protocol package, the manifest schema). CI runs `npm run api:check`, which fails when the built API differs from the snapshot. To change the API on purpose:

```sh
npm run build
npm run api:update   # rewrites api/*.api.md
git diff api/        # review: is any change breaking (see above)?
```

Commit the snapshot with the change. A reviewer reads the diff of `api/` against this page. Only additions are allowed in a minor release, and any removal or narrowing waits for the next major, with a deprecation first.

The snapshot covers TypeScript only. The admin API's shapes are TypeScript types in `@graftweb/rootstock-protocol`, so changes to them show up too, but a change to what the server does with them does not. The conformance suite and the upgrade drill cover that.
