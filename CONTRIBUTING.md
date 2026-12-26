# Contributing

## Layout

See [docs/design](docs/design/README.md) §2 for the packages and the directories in `packages/server`.

## Commands

```sh
npm install
npm run build       # every package, protocol first; then links the rootstock command (npm skips it while dist/ is missing)
npm run typecheck   # the whole repository, sources and tests
npm test            # unit tests (vitest), and the server's tests in a real workerd process
npm run conformance # the conformance suite against a fresh workerd process (packages/conformance)
npm run test:e2e    # the examples in Chromium (examples/e2e; first: npx playwright install chromium in examples/)
```

## Conventions

- TypeScript, ES modules, strict mode. Packages that run in workers have no runtime dependencies beyond the platform.
- Tests live in each package's `test/` directory, named `*.test.ts`.
- Commit messages: `type(scope): summary` (`feat(server): …`, `fix(auth): …`, `docs(design): …`).
- Code, comments and documents describe the code and its reasons; they do not refer to issue trackers, chat threads or people.
- A change of behavior updates `docs/design` in the same pull request. The Chinese text is the source; [docs/design/en](docs/design/en/README.md) is its translation, section by section. Update the English sections whose source you changed, if you can, and record it with `node scripts/docs/translations.mjs --stamp <section>…`; CI lists the sections that are behind (as warnings), and a release brings them up to date.

## Releases

See [docs/contributing/release.md](docs/contributing/release.md): lockstep versions, the release scripts in `scripts/release/` and the workflows.
