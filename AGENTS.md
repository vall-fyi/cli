# vall-cli

The `vall` command line (npm `@vall.fyi/cli`). Bun + TypeScript, no runtime dependencies; `bun build --compile` makes one
binary per platform (`scripts/build.sh`). README.md has commands, credentials and the release steps.

- `src/main.ts` routes commands; `src/core/` is shared (args, config dir, keychain, accounts sign-in, HTTP to apps);
  `src/commands/` are account/org/api/update; `src/apps/<app>.ts` is one subcommand per app.
- Apps are called only through their documented API (`/api/v1`, listed in `<app>.vall.fyi/openapi.json`). Add a
  subcommand by writing `src/apps/<app>.ts` with `api()` from `core/http.ts` and registering it in `main.ts`.
- `src/env-main.ts` is `vall-env` (just `vall env`, for CI): compiled like `vall` and also bundled for Node
  (`dist/env/vall-env.mjs`, npm `@vall.fyi/env`). So everything `vall env` reaches (`src/apps/env.ts`, `src/core/`) uses
  node: APIs only (`core/sys.ts` for spawn/which/stdin), never `Bun.*`; a unit test bundles it and checks.
- Sign-in is accounts' CLI device grant: vall-platform `services/accounts/src/device.ts`.
- `src/apps/pass/crypto.ts` is a copy of `vall-pass/src/crypto.ts`; re-copy when Pass changes its scheme.
- Never print a token or key. Tests: `bun test test/unit.test.ts`, `bun test/e2e.ts` (live, after a build; run it under
  `flock /tmp/claude-1000/vall-e2e.lock`, log to a file, read FAIL lines and the tail).
- Don't publish to npm or GitHub releases: the owner does.
