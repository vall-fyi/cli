# Changelog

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
