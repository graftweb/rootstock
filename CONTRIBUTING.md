# Contributing

## Layout

See [docs/design](docs/design/README.md) §2 for the packages and the directories in `packages/server`.

## Commands

```sh
npm install
npm run build       # every package, protocol first
npm run typecheck   # the whole repository, sources and tests
npm test            # unit tests (vitest)
```

## Conventions

- TypeScript, ES modules, strict mode. Packages that run in workers have no runtime dependencies beyond the platform.
- Tests live in each package's `test/` directory, named `*.test.ts`.
- Commit messages: `type(scope): summary` (`feat(server): …`, `fix(auth): …`, `docs(design): …`).
- Code, comments and documents describe the code and its reasons; they do not refer to issue trackers, chat threads or people.
- A change of behavior updates `docs/design` in the same pull request.

## Releases

See [docs/contributing/release.md](docs/contributing/release.md): lockstep versions, the release scripts in `scripts/release/` and the workflows.
