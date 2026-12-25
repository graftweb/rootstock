# Making a release

For maintainers. Nothing is published yet: the first release, 0.1.0, waits for a maintainer's decision, and the workflows below are not triggered automatically.

## Versions

Every published package shares one version (lockstep): the tag `vX.Y.Z` releases every package in `scripts/release/packages.mjs` at X.Y.Z. Their dependencies and peer dependencies on each other are `^X.Y.Z`, so that a project's Rootstock packages resolve to one copy of each (before 1.0.0, `^0.Y.Z` takes patch releases of `0.Y` only); in the repository they are `^0.0.0`, which the workspaces satisfy. The repository itself stays at `0.0.0`: `scripts/release/version.mjs` sets the versions on a release's checkout (also the dependencies of the private `packages/conformance` on the published packages) and is not committed. A tag `vX.Y.Z-rc.N` is a release candidate (a GitHub pre-release, npm dist-tag `next`). Versions before 1.0.0 may break APIs in minor releases; the release notes say how to upgrade.

The packages, in publishing order: `@graftweb/rootstock-protocol`, `@graftweb/rootstock-host`, `@graftweb/rootstock`, `@graftweb/rootstock-server`, `@graftweb/rootstock-graft`, `@graftweb/rootstock-cli`. `packages/conformance` is private and never published. `@graftweb/rootstock-graft`'s peers on Graft (`@graftweb/host`, `@graftweb/app`) follow Graft's releases, not this one: raise them by hand when a Graft release changes what the integration needs.

## Before a release

1. **Release notes:** `docs/release-notes/X.Y.Z.md`, for users: what is new, what users of the previous release must change, known limits. Without it the GitHub release lists the `feat`, `fix` and `perf` commit subjects since the previous tag (`scripts/release/changelog.mjs`).
2. **Platform versions:** the `workerd` peer range of `@graftweb/rootstock-cli`, the `compatibility_date` in `packages/server/wrangler.jsonc` and the versions in the release notes' platform requirements agree with what the conformance suite last passed on, on workerd and on Cloudflare (`packages/conformance`, [docs/design](../design/README.md) §9).
3. **Check locally**, on a clean checkout (it rewrites versions): `scripts/release/build-assets.sh 0.1.0-rc.0 /tmp/rootstock-release` sets the versions, builds, typechecks, runs the unit tests, packs every package and checks that the tarballs have the files tools load by path (the manifest schema, the platform worker bundle, the `rootstock` binary). Or `node scripts/release/publish-local.mjs --dry-run`, which does the same in a git worktree of HEAD and then runs `npm publish --dry-run` for each tarball.

## Publishing

There are two ways; use one per version.

**From GitHub (once enabled).** Enable it by uncommenting the `push: tags` trigger in `.github/workflows/release.yml` and adding the repository secret `NPM_TOKEN` (an npm granular access token with publish rights to the `@graftweb` packages above; an account in the `graftweb` organization).

1. **Tag:** `git tag -a vX.Y.Z -m vX.Y.Z <commit on main> && git push origin vX.Y.Z`.
2. **Release:** `release.yml` runs on the tag: `build-assets.sh`, the conformance suite on workerd, `npm publish --dry-run`, and a GitHub release with the tarballs, `release.json`, `SHA256SUMS` and the notes. Without the tag trigger, `workflow_dispatch` (version) builds and checks the same and keeps the assets as a workflow artifact, with no GitHub release.
3. **npm:** run `.github/workflows/publish.yml` by hand (version; publish). It downloads the release's tarballs, checks them against `SHA256SUMS` and publishes them in dependency order with provenance, skipping versions already on npm. Without `publish` it is a dry run.

Later, npm trusted publishing (OIDC) can replace the token: make each package trust `graftweb/rootstock`, workflow `publish.yml`, then drop `NODE_AUTH_TOKEN` from the workflow and delete the secret. A package's `repository.url` must then stay `github.com/graftweb/rootstock`.

**From a maintainer's machine.** On a checkout of the commit to release, logged in to npm (`npm login`, two-factor authentication on):

```sh
node scripts/release/publish-local.mjs --dry-run           # build and check everything, publish nothing
node scripts/release/publish-local.mjs                     # publish 0.1.0 (--version X.Y.Z for another)
```

It builds the release in a git worktree of HEAD (`dist/release/worktree`, removed afterwards) with `build-assets.sh`, keeps the assets in `dist/release/<version>/` and publishes every package in dependency order, asking for a one-time password when npm wants one. Versions already on npm are skipped and complete assets are reused, so after an interruption run it again. Then tag the published commit and push the tag; if the tag trigger is enabled, `release.yml` makes the GitHub release, and `publish.yml` is not run for this version.

## After a release

- Raise `@graftweb/rootstock*` in the projects that use them (the examples in `examples/` use the workspaces through `file:` and need nothing).
- A deployment on Cloudflare updates with `npm run deploy:cloudflare -w packages/server` from the tag; a self-hosted one by upgrading `@graftweb/rootstock-cli` and `@graftweb/rootstock-server` and restarting `rootstock serve`. Migrations of Rootstock's own Durable Objects run on first use; a release that needs more says so in its notes.
