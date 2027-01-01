# Changelog

## 0.8.1

- `vall review local` started in a folder of the repository sends the new files of the whole repository, by their names from its top. Those elsewhere were left out without a word. Before the first commit it sends files as they are now, not as they were when added. Your own git settings (prefixes, text conversions, quoted names) no longer change what is sent.
- Waiting for a review, a Pilot run or a notification (`--wait`) goes on through a short outage, up to a minute. It ended with an error.
- `vall tasks list --label a --label b` sends two labels. Tasks with one label named `a,b` were shown too.
- `vall_find_tool` (`vall mcp`) finds the right app for more everyday words: "update a cell", "link page", "voice over", "site visitors", "back up my database", "make …", "connect …".
- `npx @vall.fyi/cli` says what to do when the program for your system wasn't installed, and on Alpine.

## 0.8.0

**Scripts may notice:**

- An option a command doesn't know is refused before anything is read or sent (exit code 2), with the nearest one named. It was ignored: `vall tasks archive -p WEB --stats Shipped`, a typo for `--status`, archived every done column. This is so for every command.
- An option that takes one value, given twice with different values, is refused. The last one won.
- `vall logout --help` prints help. It signed you out.
- `vall env import --folder` is refused: the folder was never used, everything went to the top level.
- `vall-env export` writes a value of several lines (a key file) in single quotes with real line breaks, so `source .env` reads it as it is. It wrote `\n`.
- `vall_find_tool` (`vall mcp`) answers a question with tools that read, not ones that change something.
- `vall cron sync` works on a crontab with comments, `PATH=` or lines Cron can't watch. It stopped with "undefined is not an object" after making the heartbeats, and installed nothing. Run it again: the heartbeats made then are used, not doubled.
- `vall pilot ask --screenshot` works without a value, as the help says.
- `vall pass request --wait` and `save --wait` take whole seconds; `30s` was read as 600, and `2m` as no wait.

## 0.7.1

- `vall pass edit` keeps the password an item had before (the last ten, as Pass in the browser does). It was thrown away. A password given with `--set password=` follows your organization's password rules.
- `vall env set`, `import` and `personal set` no longer say "secret" for a variable that is plain config: without `--config` or `--secret`, an existing one stays what it is. A new one is a secret, as before.
- `vall flags set <key> --rollout ""` (a CI variable that isn't set) is refused; it set the rollout to 0 %. `--value on` sets the value of a string flag to the word on.
- `vall env set --generate ""` and `vall ci add --ttl 10m` are usage errors; the first stored an empty value, the second took the default time.

## 0.7.0

**Scripts may notice:**

- `vall api … -d @file` takes the type from the file's name (`.json`, `.txt`, `.png`); it said JSON for every file. JSON in a file called `.txt` now goes out as text: rename it or add `-H 'content-type: application/json'`. Without a known name, and with `-d -`, JSON is still sent as JSON and the rest as plain bytes.
- `vall api … -d @file` and `-d -` send the bytes as they are. They were read as text, so a picture or an archive arrived damaged and the command still reported success. **If you uploaded files other than text this way, upload them again.** `vall files upload` was never affected.
- `vall api` prints an answer that isn't JSON byte for byte, with `--raw` JSON too; a line end was added and bytes that aren't UTF-8 were replaced. `-o` was right before.
- `vall env export` and `vall env pull` write quotes, backslashes, `$` and backticks so that bash, Node and the dotenv packages read back exactly the stored value. Values with quotes (JSON, for example) kept a backslash too many in Node.
- `vall api … -q label=one -q label=two` sends both; only the last one was sent.

New:

- `vall mcp`: `vall_find_tool` understands everyday words ("create a survey", "move file", "out of office"), looks at arguments too, and puts tools that delete or disconnect last unless they were asked for. Operations inside grouped tools (Video, Frame) are found one by one.
- `vall api <app>` lists the few routes beside `/api/v1` with their whole address, and `vall api <app> GET https://<app>.vall.fyi/…` calls them. A route that answers with a signed link gives the file.
- `vall tasks archive-after -p KEY <days|never>`: when finished tasks are archived by themselves. `vall tasks list --archived=any` lists archived tasks among the others; it listed only the archived ones.
- `vall env run --watch` restarts the command with fresh values before a dynamic secret (a database user or key with a lifetime) runs out. It only looked at versions, so the command lost its database when the time was up.
- `vall cron exec <slug>` with a read-only key says that the key isn't given the ping address (Cron stops handing them out to keys and people who can only read) and runs the command without pings.

## 0.6.1

- `vall mcp`: a tool call whose answer got lost, because the app was being updated or the connection dropped, is sent again with the same key, and the app does it once. Before, the agent couldn't tell and often did the step twice.
- Help and README: signing in from CI needs `--org <handle>` beside `--oidc`.

## 0.6.0

**Scripts may notice:**

- `vall review --gate` passes only when the review is finished: skipped, cancelled, unfinished or nothing read exits 1, and `--gate` with `--no-wait` exits 2. Files left out of a local review (binary, over 200 KB) are named.
- `vall notify send --wait` exits 3 while the message isn't delivered yet; it exited 0.
- `vall cron exec` runs your command even when Cron can't be reached, passes signals on, and tries the end ping three times.
- `vall env set KEY` refuses an empty value from a pipe (`KEY=` stores one). `$`, backticks and `\` in a value survive `vall env export` in bash, Docker Compose, Node and back into Env.
- `vall flags set` takes on, off, true or false for a yes/no flag and refuses anything else; it read a typo as off.

New:

- `vall feedback "<text>" --app <app>` tells us what is broken or missing. Agents have the same in `vall mcp`: `vall_feedback`, always listed.
- `vall pass save "GitHub" --reason "…" --generate` and `pass_ask_to_save` in `vall mcp`: an agent that made a login asks you to save it. The password is encrypted on your computer; you pick the vault in Pass.
- `vall tasks archive`, `restore` and `list --archived`.
- `vall files get` and `vall api -o` write a download to disk as it comes, at any size, and give it its name when it is whole.
- `vall pass` re-keys the items in the 30-day bin with the vault; `rm` says how long an item waits there.
- `vall mcp`: `vall_use_org` isn't marked read-only any more, since it decides where later writes go.
- On macOS the keychain gets secrets over stdin, not as an argument other programs can see.

## 0.5.1 (2026-12-23)

- Output over 64 KB arrives whole when it is piped into another program. Every command, `vall env export` and `vall api` too, cut it off there and still exited with 0. **If you pipe the variables of a large project, check what arrived.** Same fix in `vall-env`.
- `vall env import` and a piped `vall env set` read UTF-8 and UTF-16 files; any other encoding is refused with a message. Letters like ä or č from such a file were stored damaged.
- `vall hooks listen`, `tail` and `exec` get the webhooks that came in while the connection was down; they were missed.
- `vall mcp`: a misspelt or quoted `read_only` in `mcp.toml` is an error; the agent could write.
- `vall env set` and `unset` in an environment that needs approval say the change waits for approval; they printed `KEY set (vundefined)` or `KEY deleted`. `unset --json` lists those keys under `pending`.
- `vall env run --watch` tries again when the changed values couldn't be read; it never restarted the command for that change.
- `vall env export -o FILE --force` makes an existing file readable only by you (it kept the old permissions).
- `vall pass` reads every item (it stopped at 2,000, and `unshare` failed for such accounts); `get --field custom:LABEL` reads a custom field.
- `vall files get` without `-o` never replaces a file that's already there.
- `vall pass ssh-agent --socket PATH` refuses a path that isn't a socket (it deleted the file).

## 0.5.0 (2026-12-21)

- `vall completion bash|zsh|fish`: shell completion for commands and their subcommands (files after that). bash:
  `source <(vall completion bash)`; zsh: `source <(vall completion zsh)` after compinit; fish:
  `vall completion fish > ~/.config/fish/completions/vall.fish`.
- `--json` on write commands: `env set|unset|seal|get|import`, `env personal set|rm`, `env required add|rm`, `files get|rm`,
  `monitor test-alert`, `shots <url>`, `pass edit|rm|share|role|unshare`, `links export -o`, `cron sync --apply`,
  `ci on|off|repin|rm`, `hooks replay`, `login`, `logout` and `org use` print the result as JSON instead of a sentence.
- `vall mcp`: a repo's `.vall/mcp.toml` can no longer pick the org on its own. Its `org` is used only when your own
  `mcp.toml` lists it at the top: `repo_orgs = ["acme"]`; otherwise `vall mcp` says so on stderr (and in `--check`) and stays
  in your org. Before, a cloned repo could move the agent into any other org you belong to.
- Numbers are sent as numbers: `vall files upload` (size) and `vall files request --max-files` sent text, which the APIs now
  refuse; `vall links shorten --max-clicks 10x` and `vall cron sync --grace 1m` are usage errors (they sent no limit).
- `vall files ls --folder <id>` lists only that folder's own files, `--folder root` only top-level ones (an empty or malformed `--folder` is refused instead of listing every file); `--all` follows every page (before: the first 100 only, silently). The `files_list_files` MCP tool takes `folder` too (from Files).

- `--org` after `--` belongs to the command being run: `vall env run -- deploy --org acme` and `vall cron exec job -- … --org x` passed the command nothing (vall took it as its own org). Same in `vall-env`. `--org --json` (no handle) is refused.
- An unexpected error (a file that isn't there in `links import`, `api -d @file`, `links receipt verify`, bad JSON in `flags eval --context`…) prints one `vall: …` line and exits 1; it printed a stack trace with source lines. `VALL_DEBUG=1` shows the stack.
- `vall api <app> -X DELETE /path` sends DELETE (with the path first, `-X` was ignored: GET, or POST with `-d`). `-X` is in `vall api --help`; `-o` exits 4 on 401/403 like the rest.
- `-o -` writes the download to stdout and nothing else in `vall files get`, `vall shots` and `vall api` (it made a file named `-`).
- `vall files upload <folder>` says it's a folder (it said "Can't reach https://files.vall.fyi: EISDIR"); a missing file says "no such file".
- `vall links list --limit abc` is a usage error (it fetched nothing and printed "No links.").
- `vall tasks list`, `vall tasks my` and `vall notify list` say on stderr when more match than `--limit` (they looked complete).
- `vall mcp`: a last message without a trailing newline is answered (it was dropped at end of input); `initialize` with an unknown protocol version gets 2025-06-18 instead of an echo.
- `vall review --timeout 30s` (not a number) is a usage error; it never timed out, so a CI job waited forever. A timeout exits 3 (now in the help and README).
- `vall env set --generate 32x KEY` is a usage error; it ignored `--generate` and read the value from stdin (an empty secret in CI).
- `vall hooks listen --forward localhost:3000/webhooks` (or `:3000`) forwards to `http://localhost:3000/webhooks`; without a scheme it never reached the local server. A non-http(s) target is refused.
- `vall mcp`: a repo's `.vall/mcp.toml` can't loosen the profile you chose: `read_only = false` turned off the profile's `read_only`, `exclude = []` dropped its excludes. `read_only` and `exclude` now add up across flags, repo file and profile.
- `vall login` names the real place of the session file (it always said `~/.config/vall`, also with `VALL_CONFIG_DIR` or on Windows); `vall org use` says when `VALL_ORG` still overrides it in this shell.

## 0.4.9 (2026-12-19)

- `vall tasks show` without `--json` failed on every task ("not iterable"); it prints the checklist items again.
- `vall tasks list --done` lists done tasks (the flag was ignored); several `--label` flags are all sent.

## 0.4.8 (2026-12-18)

- `vall pass request` and the `pass_request_item` MCP tool show the code to type when the vault or organization requires it; the MCP tool then answers at once with the code instead of waiting.

## 0.4.7 (2026-12-18)

- `vall review`: Azure DevOps pull requests (`https://dev.azure.com/org/project/_git/repo/pullrequest/12`, `org.visualstudio.com` links); `vall review local` reads Azure DevOps remotes (https and ssh).

## 0.4.6 (2026-12-18)

- `vall review`: Bitbucket Cloud pull requests (`https://bitbucket.org/workspace/repo/pull-requests/14`); `vall review local` reads Bitbucket remotes.

## 0.4.5 (2026-12-18)

- `vall review`: GitLab merge requests (`https://gitlab.com/group/sub/project/-/merge_requests/12`, `group/sub/project!12`, `group/sub/project 12`); `vall review local` reads GitLab and other non-GitHub remotes.

## 0.4.4 (2026-12-18)

- `vall monitor apply -f checks.yaml` (create, change, prune; `--dry-run`), `vall monitor list`, `vall monitor test-alert`.
- `vall env`: honours environment policies (runtime-only, file export, local cache); tells Env what a read is for and drops its offline copy when caching isn't allowed.

## 0.4.3 (2026-12-18)

- `vall pass ssh-agent`: serves the SSH keys in Pass (Ed25519, ECDSA, RSA) from memory on a 0600 socket; `--vault`, `--confirm`, `--idle`.
- `vall pass request`: an agent asks for one item field; a person approves in Pass; the answer is sealed to a one-time key made here.
- `vall mcp`: `pass_request_item` / `pass_get_agent_request` run locally, so the secret never passes through Pass's MCP.

## 0.4.2 (2026-12-18)

- `vall pass add|edit|rm|mkvault|share|role|unshare|vaults|members`: write and admin commands (API key needs `pass:write`).
- `vall pass`: Argon2id key derivation, group vaults, tamper protection (items bound to id + vault + revision; pinned public keys, confirm or `--yes` on change), the org's password rules for typed and generated passwords. Required for Pass from now on: older CLIs can't read the new item format.

## 0.4.1 (2026-12-17)

- `vall pass`: Secret Key accounts (2SKD) — from `VALL_PASS_SECRET_KEY`, or asked once and kept in the config dir. Needed to unlock Pass from now on.
- `vall pilot hosted list|start|end` and `vall pilot run-workflow --hosted`: browsers vAll hosts (gVisor).
- `vall env set --dynamic APP [--ttl 1h] [--scopes …] KEY`: a vAll API key minted fresh on every read.

## 0.4.0 (2026-12-17)

- `vall review local`: reviews uncommitted changes (`git diff HEAD` + new files, `--staged`, `--diff-file`).
- `vall cron ls|run|projects|sync|exec`: heartbeats from `crontab -l`, wrapped crontab (`--apply`), wrap one command.
- `vall pilot health|picker|route --block/--fulfill|unroute|frame -o|trace -o`.
- `vall env --folder`, `--personal` overrides (`personal ls|set|rm`), `vall env run --watch [--interval S]`.
- `vall review owner/name 42` (or a PR URL): queues an AI review in vAll Review, waits and prints the findings;
  `--depth quick|standard|deep`, `--full`, `--ai`, `--no-wait`, and `--gate critical|major|minor|nit` exits 1 while open
  findings at or above it remain (CI, coding agents). `vall review audit owner/name [--ref] [-o report.md]` audits a whole
  repository; `show`, `list`, `audits`, `findings`, `repos`.
- `vall env export -f yaml|docker`: YAML (`KEY: "value"`) and a Docker `--env-file` (refused when a value spans lines).
- `vall pilot run-workflow <id> --input name=value …` fills the workflow's `{{name}}` inputs. Pilot now answers a failed
  browser command with 422 (was 502); the CLI reads that answer (needs the Pilot deploy of 2026-12-15).
- `vall hooks listen hk_a=<url> hk_b=<url> …` forwards several endpoints at once; `--strip-prefix /x` and `--no-path`.
- `vall hooks exec hk_… [--respond] -- <cmd> [args…]`: runs a local command per request (no shell; body on stdin,
  `HOOKS_METHOD`, `HOOKS_PATH`, `HOOKS_QUERY`, `HOOKS_HEADERS`, `HOOKS_REQUEST_ID`, `HOOKS_CONTENT_TYPE`; one at a time,
  30 s and 64 KB each). With `--respond` its output answers the waiting sender (exit 0 → 200, else 500).

## 0.3.0 (2026-12-10)

- `vall env set --sealed KEY` and `vall env seal KEY …`: sealed secrets are read only by the CLI and API keys (never in a
  browser or over MCP); one-way. `ls` marks them `sealed`.

- CI access (OIDC): `vall login --oidc [--org] [--rule] [--apps]` and `--oidc` on any command (`vall-env run|pull|export --oidc`)
  exchange the pipeline's identity token (GitHub Actions, GitLab `VALL_ID_TOKEN`, Bitbucket, `VALL_OIDC_TOKEN`) at accounts
  for a short-lived token for every app the org's rule grants; `vall token`, `vall whoami` and `vall mcp` use it too. Cached
  in `oidc.json` (0600) for the job.
- `vall ci rules|add|on|off|repin|rm|test`: the org's CI access rules (owners and admins).
- `vall-env pull`: same as `export`.
- `vall mcp --read-only` trusts each tool's `readOnlyHint` only (every vAll app annotates its tools); a tool without it counts as a write.
- `vall mcp`: a call right after `vall_enable` reaches the new app's tools even when the client doesn't list tools again.

## 0.2.0 (2026-12-08)

- `vall token [--org]`: prints a fresh 1-hour access token (stdout only) for any app's REST API or MCP endpoint.
- `vall mcp`: a stdio MCP server for every vAll app, signed in as `vall login`. Explore mode by default (`vall_apps`,
  `vall_find_tool`, `vall_enable`, `vall_disable`, `vall_use_org`; `notifications/tools/list_changed` on change), tools named
  `<app>_<tool>`, app answers unchanged. Profiles in `~/.config/vall/mcp.toml` (`apps`, `read_only`, `exclude`, `org`),
  per-repo `.vall/mcp.toml`; precedence flags > repo > profile > explore. Tokens refresh themselves and never reach the client.
- A long-running process follows `vall logout` / `vall login` in another terminal; a session revoked server-side no longer
  removes a newer sign-in.
- `vall update` on npm / bun installs updates through that package manager (version from the npm registry).
- `https://vall.fyi/cli/install.sh`: installs or updates with npm (or bun), checks the Node / Bun version, idempotent.
- `vall apps` shows each app's summary again.
- `vall notify` (send/get/list/destinations/templates/dead/replay).

## 0.1.0 (2026-12-06)

- First release: `vall` for every app (env, flags, hooks, links, pass, pilot, shots, tasks, api) and `vall-env`.
