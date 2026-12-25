# vall

One command line for every vAll app. Each app is a subcommand; `vall api` reaches any app through its documented API.

```sh
curl -fsSL https://vall.fyi/cli/install.sh | sh  # npm (or bun) global install; run again to update. Or: npm i -g @vall.fyi/cli
vall login                                       # opens your browser; approve the code
claude mcp add vall -- vall mcp                  # every vAll app as MCP tools for Claude Code (codex mcp add vall -- vall mcp)
vall tasks list -p NTS
vall env run -- npm start
vall hooks listen hk_… --forward http://localhost:3000/webhooks
vall pass get "Work/GitHub"
vall api contacts GET /contacts -q limit=5       # any app, any documented operation
```

Docs: https://vall.fyi/docs/platform/cli

## Commands

| | |
|---|---|
| `login`, `logout`, `whoami` | sign in through the browser (RFC 8628 device code); who and which org commands act as |
| `org list`, `org use <handle>` | your orgs; the default org for commands (`--org <handle>` or `VALL_ORG` for one command) |
| `apps` | every vAll app |
| `ci` | `rules add on off repin rm test`: the org's CI access (OIDC) rules (owners, admins) |
| `token` | a fresh 1-hour access token for the org on stdout, nothing else: `curl -H "Authorization: Bearer $(vall token)" …` |
| `mcp` | stdio MCP server for every app (below) |
| `api <app> [METHOD path]` | list an app's operations (from `/openapi.json`), or call one: `-d json\|@file\|-`, `-q k=v`, `-H 'k: v'`, `-o file`, `-i` |
| `cron` | `ls run projects`, `sync` (crontab -l → a heartbeat per line, wrapped crontab; `--apply` installs it), `exec <slug\|id\|ping URL> -- cmd` (/start, exit code, last 100 KB of output) |
| `env` | `projects envs ls get set unset export import run validate compare required init whoami` (also on its own as `vall-env`, below) |
| `files` | `upload` (any size, resumable) `ls get rm share request requests` |
| `flags` | `projects list get create set eval stale schedule` (was `vall-flags` / flags.mjs) |
| `hooks` | `list listen exec tail replay` (was hooks.mjs) |
| `links` | `shorten list get pause resume check seal delete stats campaigns export import`, `receipt verify <file>` (offline Ed25519 check of a sealed link) |
| `monitor` | `apply -f checks.yaml` (`--prune`, `--dry-run`), `list`, `test-alert` |
| `notify` | `send` (`--wait` follows delivery) `get list destinations templates dead replay` |
| `pass` | `ls get otp`, writes (`add edit rm mkvault share role unshare`), `request` and `save` (AI agents: you approve in Pass), `ssh-agent` (SSH keys from Pass, memory only), decrypted locally with your master password (was pass.js) |
| `pilot` | `browsers tabs active-tab open reload close activate screenshot text html links forms tables frames click type send workflows run-workflow runs run ask` (was Pilot's `pilot` binary) |
| `review` | `<owner/name> <pr>` or a PR URL (queue, wait, print findings; `--depth`, `--full`, `--ai`, `--gate major` exits 1), `audit <owner/name> [--ref] [-o report.md]`, `show list audits findings repos` |
| `shots` | `<url> [-o file] [options]`, `list` (was shots.mjs) |
| `tasks` | `projects list my show add move assign comment done archive archive-after restore` |
| `feedback` | `"<text>" [--app <app>] [--url <page>]`: tell the people who build vAll what is broken or missing |
| `update` | the latest vall: through npm / bun when installed that way, else the release binary (checksum verified) |

Every command takes `--json` for raw output, write commands too (`env set`, `files rm`, `org use`, `pass edit`… print the
result as JSON instead of a sentence). Shell completion: `source <(vall completion bash)` (or `zsh`; fish:
`vall completion fish > ~/.config/fish/completions/vall.fish`). Exit codes: 0 ok, 1 error, 2 usage, 3 still running after `--timeout` (review), 4 not signed in / not allowed. `-o -` (files get, shots, api) writes to stdout. `VALL_DEBUG=1` prints the stack of an unexpected error.

The per-app CLIs (hooks.mjs, shots.mjs, pass.js, flags.mjs / the `vall-flags` npm bin, Pilot's `pilot`, the Go
`vall-env`) are gone; their commands are all here.

## vall mcp (Claude Code, Codex, any MCP client)

```sh
claude mcp add vall -- vall mcp            # Claude Code
codex mcp add vall -- vall mcp             # Codex
vall mcp --profile dev                     # a profile from ~/.config/vall/mcp.toml
```

One stdio server for every vAll app, signed in as `vall login` (no token in the client's config; it refreshes the 1-hour
access token itself, follows `vall logout` / a new `vall login`, and a revoked session turns into a tool error saying
`vall login`). Tool calls go to the app's own MCP endpoint (`<app>.vall.fyi/mcp`) and its answer comes back unchanged.
Tools are named `<app>_<tool>` (`tasks_create_task`).

**Explore mode** (default): the client sees six tools: `vall_apps` (apps with MCP tools, one line each), `vall_find_tool`
(keyword search across every app's tools), `vall_enable` / `vall_disable` (load or unload an app's tools; the server sends
`notifications/tools/list_changed`), `vall_use_org` (switch org) and
`vall_feedback` (tell us what blocked the agent; also listed with `--read-only`). The agent loads what it needs, so the tool list stays short.

**Profiles** (`~/.config/vall/mcp.toml`, i.e. the config dir):

```toml
[profiles.dev]
apps = ["tasks", "notify", "env"]
read_only = true          # only tools with readOnlyHint (apps that don't annotate: the platform's read-verb rule, list_/get_/search_…)
exclude = ["*_delete_*"]  # rarely needed; globs on <app>_<tool> or the app's own name
org = "acme"
```

**Per repo:** `.vall/mcp.toml` (the nearest one walking up from the cwd) takes the same keys plus `profile = "dev"`; its apps
are loaded at start. Precedence per setting: flags (`--profile`, `--apps a,b`, `--read-only`, `--org`) > `.vall/mcp.toml` >
profile > explore default, except `read_only` and `exclude`, which add up: a repo file can't turn off your profile's `read_only`
or drop its excludes. A repo file's `org` is used only when your own `mcp.toml` lists it at the top, `repo_orgs = ["acme"]`;
otherwise `vall mcp` says so on stderr and stays in your org (a cloned repo can't move the agent into another of your orgs).
The explore tools are always there. `vall mcp --check` prints what it would start with.

Apps without an MCP endpoint are listed by `vall_apps` as REST-only (`vall api <app>`).

## vall-env (CI and deployments)

`vall-env` is `vall env` on its own, built from the same source (`src/env-main.ts` → `src/apps/env.ts` + `src/core/`):

```sh
export VALL_ENV_API_KEY=vk_live_…                 # Env → Settings → API keys ("Read only" is enough for run/export/get)
npx @vall.fyi/env run -p shop -e prod -- node server.js      # one JS file, Node ≥ 18 or Bun, no dependencies
curl -fsSL https://vall.fyi/install.sh | sh -s -- --env-only # or the compiled binary
vall-env export -p shop -e prod > .env
```

With a key it needs no login and no keychain; the only thing it writes is the offline cache. Without one it falls back to the
session `vall login` saved. Commands, flags and exit codes are `vall env`'s.

Offline cache (from the legacy envs CLI): with an API key, `run` and `export` save an AES-256-GCM copy of the values after
each fetch (`src/apps/env-cache.ts`; file key derived from the API key, bound to URL + project + env; OS cache dir or
`VALL_ENV_CACHE_DIR`). When Env can't be reached (network error or 5xx) they use it if it is younger than `VALL_ENV_CACHE_TTL`
(default `72h`, `0` = off) and say so on stderr; a 401/403/404 deletes it. `--no-cache` skips it for one call. Sessions
(`vall login`) get no cache: their access token changes hourly.

`vall-keys` (the org's provider keys for vAll apps) is listed as `system (managed by vAll)`; commands the API refuses there
(import, required keys) stop with an explanation instead of a bare 403.

Sizes (0.1.0): `vall-env.mjs` is 21 KB (8.5 KB gzipped; 12 KB before the parity ports). The compiled `vall-env-<os>-<arch>` binaries are 61–85 MB, about
the same as `vall`, because `bun build --compile` embeds the whole Bun runtime; the CLI code is a few KB of that. Use the
JS file where Node or Bun is already installed (most CI images); the binary is for machines without either.

## Credentials

0. CI: `vall login --oidc --org <handle>` (or both on one command): the pipeline's OIDC identity token (GitHub Actions with
   `id-token: write`, GitLab `id_tokens: VALL_ID_TOKEN` with `aud: https://accounts.vall.fyi`, Bitbucket `oidc: true`, any
   CI: `VALL_OIDC_TOKEN`) is exchanged at accounts for a short-lived token for every app the org's **CI access** rule grants
   (`vall ci` manages rules). `VALL_OIDC_RULE`, `VALL_OIDC_APPS`, `VALL_OIDC_AUDIENCE` override defaults.
1. `VALL_<APP>_API_KEY`, then `VALL_API_KEY`: an API key (CI, servers). A key belongs to one org and one app — the app
   it was created in — so CI that uses several apps sets one `VALL_<APP>_API_KEY` each.
2. `vall login`: a session for every app and every org you're in. Accounts gives the CLI a session token (`vk_cli_…`,
   90 days, renewed on use, only ever sent to accounts) and, per org, access tokens (`vk_live_…`, 1 hour) that apps check
   like API keys, with your live role. The session is kept in the OS keychain (macOS Keychain; Linux Secret Service via
   `secret-tool`), else in `~/.config/vall/credentials.json` (0600). Access tokens are cached in `tokens.json` (0600).
   `vall logout` revokes it; so does *Disconnect* in accounts → Settings → Connections.

Config dir: `$VALL_CONFIG_DIR`, else `$XDG_CONFIG_HOME/vall` / `~/.config/vall`, `%APPDATA%\vall` on Windows.
Other settings: `VALL_<APP>_URL` (an app's base URL), `VALL_ACCOUNTS_URL`, `VALL_KEYRING=0` (no keychain),
`VALL_NO_BROWSER=1`, `VALL_DOWNLOAD_URL` (release base for `update` and install.sh), `VALL_REGISTRY_URL` (app registry for
`vall mcp`), `VALL_NPM_REGISTRY` (for `update`), `VALL_TOKEN_TTL` (seconds: use access tokens for at most this long; tests).

**Org in the URL:** apps' pages moved to `/o/<handle>/…`; their APIs (`/api/v1`) did not. The CLI sends the org through
the token (API keys and CLI tokens carry exactly one org) and never adds `/o/<handle>`. Whether the CLI should instead
send an org header or URL is still open with the owner.

## Build and release

```sh
bun install
bun run test                           # unit tests (stand-in servers, no network)
scripts/build.sh                       # vall + vall-env for 5 platforms (bun build --compile) and vall-env.mjs → dist/release
                                       # (+ VERSION, SHA256SUMS, install.sh); npm packages → dist/npm/*.tgz (packed, not published)
bun test/e2e.ts                        # the linux binary against the live platform as the e2e user
```

Release: bump `version` in package.json and add a CHANGELOG.md entry, `scripts/build.sh`, tag `v<version>` and create a GitHub
release on `vall-fyi/cli` with every file in `dist/release/`, then publish npm (platform packages first):
`for d in dist/npm/cli-*/ dist/npm/cli/ dist/npm/env/; do (cd "$d" && npm publish --access public); done`. Installers live in
vall-home/site: `scripts/install.sh` → `site/install.sh` (standalone binary, `--env-only`) and `scripts/install-npm.sh` →
`site/cli/install.sh` (npm / bun global install, falls back to the binary without Node or Bun).

npm layout: `@vall.fyi/env` is `bin/vall-env.mjs` alone (no dependencies, no binary). `@vall.fyi/cli` is a tiny Node launcher (`bin/vall.js`, no postinstall) with `optionalDependencies` on
`@vall.fyi/cli-{linux,darwin}-{x64,arm64}` and `@vall.fyi/cli-windows-x64`, each with `os`/`cpu` set so npm installs
only the matching binary (the esbuild pattern).
