# Making a release

For maintainers. 0.1.0 was published from a maintainer's machine (below); every later release goes through the workflows.

## Versions

Every published package shares one version (lockstep): the tag `vX.Y.Z` releases every package in `scripts/release/packages.mjs` at X.Y.Z. Their dependencies and peer dependencies on each other are `^X.Y.Z`, so that a project's Rootstock packages resolve to one copy of each (before 1.0.0, `^0.Y.Z` takes patch releases of `0.Y` only); in the repository they are `^0.0.0`, which the workspaces satisfy. The repository itself stays at `0.0.0`: `scripts/release/version.mjs` sets the versions on a release's checkout (also the dependencies of the private workspaces, `packages/conformance` and `examples`, on the published packages) and is not committed. A tag `vX.Y.Z-rc.N` is a release candidate (a GitHub pre-release, npm dist-tag `next`). Versions before 1.0.0 may break APIs in minor releases; the release notes say how to upgrade.

The packages, in publishing order: `@graftweb/rootstock-protocol`, `@graftweb/rootstock-host`, `@graftweb/rootstock`, `@graftweb/rootstock-server`, `@graftweb/rootstock-graft`, `@graftweb/rootstock-cli`. `packages/conformance` and `examples` are private and never published. Every package's `repository.url` is `github.com/graftweb/rootstock`, which trusted publishing and provenance check (`build-assets.sh` refuses a release otherwise). `@graftweb/rootstock-graft`'s peers on Graft (`@graftweb/host`, `@graftweb/app`) follow Graft's releases, not this one: raise them by hand when a Graft release changes what the integration needs.

## Before every release

1. **Release notes:** `docs/release-notes/X.Y.Z.md`, for users: what is new, what users of the previous release must change, known limits. Without it the GitHub release lists the `feat`, `fix` and `perf` commit subjects since the previous tag (`scripts/release/changelog.mjs`).
2. **API reference:** `typedoc.json` lists every published package; a package with more than one entry module (a subpath export such as `@graftweb/rootstock-graft/host`) lists them in its own `typedoc.json`. CI runs `npm run docs:api -- --treatWarningsAsErrors`, which fails when the public API refers to a type that is not exported. It also runs `npm run api:check`, which fails when the public API differs from the snapshot in `api/`. Before a minor or patch release, `git diff vPREVIOUS -- api/` must show only additions ([Compatibility](../guide/compatibility.md)).
3. **Translations:** `node scripts/docs/translations.mjs --check` passes: every section of [docs/design/en](../design/en/README.md) is translated from the current Chinese text (update the sections it lists, then `--stamp` them).
4. **Platform versions:** the `workerd` peer range of `@graftweb/rootstock-cli`, the `compatibility_date` in `packages/server/wrangler.jsonc` and the platform requirements in the release notes agree with what the conformance suite last passed on, on workerd and on Cloudflare (`packages/conformance`, [docs/design](../design/README.md) §9).
5. **Check locally**, on a clean checkout (it rewrites versions): `scripts/release/build-assets.sh 0.1.0-rc.0 /tmp/rootstock-release` sets the versions, builds, typechecks, runs the unit tests, packs every package and checks that the tarballs have the files tools load by path (the manifest schema, the platform worker bundle, `workerdConfig()`, the `rootstock` binary). `node scripts/release/first-publish.mjs --dry-run` does the same in a git worktree of HEAD and then runs `npm publish --dry-run` for each tarball.

## The first release

npm trusted publishing needs packages that exist, so the first version is published once from a maintainer's machine; every later release is published by `publish.yml`.

1. **Publish.** On a checkout of the commit to release, logged in to npm (`npm login`, an account in the `graftweb` organization, with two-factor authentication on):

   ```sh
   node scripts/release/first-publish.mjs --dry-run      # build and check everything, publish nothing
   node scripts/release/first-publish.mjs                # publish 0.1.0 (--version X.Y.Z for another)
   ```

   It builds the release in a git worktree of HEAD (`dist/release/worktree`, removed afterwards; the working tree is left alone) with `scripts/release/build-assets.sh`, keeps the assets in `dist/release/<version>/`, and publishes every package in dependency order with `--access public`. It asks for a one-time password when npm wants one, and again when it has expired (or takes `--otp <code>`). Versions already on npm are skipped and complete assets are reused, so after an interruption run it again.
2. **Trust.** Make every package trust `publish.yml`:

   ```sh
   node scripts/release/trust.mjs --dry-run
   node scripts/release/trust.mjs                        # or: --npm "npx -y npm@latest" if this npm has no "npm trust"
   ```

   It runs `npm trust github <package> --file publish.yml --repository graftweb/rootstock --allow-publish` for each published package (asking for one-time passwords the same way, or `--otp <code>`) and skips packages that trust the workflow already. Without `npm trust` it prints each package's settings page on npmjs.com and the values: Trusted Publisher → GitHub Actions, `graftweb` / `rootstock`, workflow `publish.yml`, no environment.

   When the repository or the workflow changes (the packages trust another repository, for example one the repository moved from), run it with `--replace`: it revokes each package's other GitHub Actions trust relationships (`npm trust revoke`) and adds this one. Check first with `--dry-run --replace`.
3. **Tag** the published commit `v0.1.0` and push the tag: `release.yml` makes the GitHub release with the same assets (rebuilt from the tag). Do not run `publish.yml` for this version: it is on npm already.

## Every later release

After the first release, every version goes through the workflows: a tag makes the GitHub release, and `publish.yml` publishes it to npm with trusted publishing and provenance. Nobody publishes from a machine any more.

1. **Release notes** and the checks above.
2. **Tag:** `git tag -a vX.Y.Z -m vX.Y.Z <commit on main> && git push origin vX.Y.Z`.
3. **Release:** `.github/workflows/release.yml` runs on the tag: `build-assets.sh` (versions, build, typecheck, unit tests, `npm pack` of every package, `release.json`, `SHA256SUMS`), the conformance suite on workerd, `npm publish --dry-run`, and the GitHub release with the assets and the notes.
4. **API reference:** `.github/workflows/pages.yml` runs on the tag (not on release candidates) and publishes the TypeDoc reference (`npm run docs:api`, `dist/api`) to GitHub Pages; Pages must use "GitHub Actions" as its source. Run it by hand with a tag to republish.
5. **npm:** run `.github/workflows/publish.yml` by hand (version; publish). It downloads the release's tarballs, checks them against `SHA256SUMS` and publishes them in dependency order, skipping versions already on npm. It uses npm trusted publishing (OIDC, npm 11.5.1 or later, with provenance) and no token: each package trusts GitHub Actions of `graftweb/rootstock`, workflow `publish.yml` (set up once by `trust.mjs`, above). Without `publish` it is a dry run.

## Without a tag

`workflow_dispatch` of `release.yml` (version) builds and checks the same without a GitHub release; the assets are a workflow artifact.

## Upgrading on Cloudflare

- **Durable Object classes are only added.** A class name is the identity of its storage on Cloudflare. Never rename or remove a class by editing `wrangler.jsonc` in place: append a migration with the next tag (`renamed_classes` for a rename, `new_sqlite_classes` for a new class), change `DURABLE_OBJECT_CLASSES` in `packages/server/src/env.ts` with it, and append the migration to `DEPLOYED_MIGRATIONS` in `packages/conformance/test/wrangler-config.test.ts`. Deployed migrations never change; the test fails when one does.
- **Dry run and compare.** `deploy-cloudflare.mjs` (and `rootstock deploy-cloudflare`, which it runs) validates with `wrangler deploy --dry-run` before uploading, then prints the live version and the one it deploys (version message `rootstock <git describe>`). Run it with `--dry-run` first on a release, and check that the live version is the one you expect to replace.
- **Staging first.** `.github/workflows/cloudflare-conformance.yml` (nightly, or run it by hand on the release commit) deploys to `rootstock-staging` and runs the conformance suite there, slow checks included. A release with a new migration is deployed to production only after it passed there: `wrangler rollback` restores code, not Durable Object migrations or data.
- **Keep `ROOTSTOCK_URL`.** It is the token issuer; changing it invalidates every token issued so far.

## After a release

- Raise `@graftweb/rootstock*` in the projects that use them (`examples/` is a workspace and needs nothing).
- A deployment on Cloudflare updates with `rootstock deploy-cloudflare` after upgrading the packages, or `npm run deploy:cloudflare -w packages/server` from the tag (see Upgrading on Cloudflare); a self-hosted one by upgrading `@graftweb/rootstock-cli` and `@graftweb/rootstock-server` and restarting `rootstock serve`.
