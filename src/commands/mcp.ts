// vall token [--org <handle>]: a fresh 1-hour access token for the org, on stdout and nothing else (for scripts and MCP
// clients that take a bearer: `Authorization: Bearer $(vall token)`).
// vall mcp [--profile <name>] [--apps a,b] [--read-only] [--org <handle>]: the stdio MCP server (src/mcp/server.ts).
import { parse, has, str } from "../core/args";
import { accessToken, signedIn } from "../core/auth";
import { die, info, log } from "../core/out";
import { resolveSettings, userFile } from "../mcp/config";
import { serveStdio } from "../mcp/server";

export async function token(argv: string[]) {
  const p = parse(argv, { cmds: { "": "" } });
  if (has(p, "help")) return log("vall token [--org <handle>]\n\nPrints a new access token (1 hour, one org, works with every vAll app's API and MCP) and nothing else.\nExample: curl -H \"Authorization: Bearer $(vall token)\" https://tasks.vall.fyi/api/v1/projects");
  if (p._.length) return die(`vall token takes no arguments (got ${p._[0]})`, 2);
  if (!signedIn()) return die("Not signed in. Run `vall login` (CI: `vall login --oidc`).", 4);
  const t = await accessToken(true);
  log(t.token);
}

export const MCP_HELP = `vall mcp [--profile <name>] [--apps a,b] [--read-only] [--org <handle>]

A stdio MCP server for every vAll app, signed in as \`vall login\`. Add it to your agent once:
  claude mcp add vall -- vall mcp
  codex mcp add vall -- vall mcp

Explore mode (default): the agent sees vall_apps, vall_find_tool, vall_enable, vall_disable, vall_use_org
and vall_feedback, and loads the apps it needs. Tools are named <app>_<tool>; answers come from the apps unchanged.

Profiles, in ${userFile()}:
  [profiles.dev]
  apps = ["tasks", "files", "env"]
  read_only = true          # only tools that read (readOnlyHint)
  exclude = ["*_delete_*"]  # rarely needed
Per repo, .vall/mcp.toml (nearest one up from the current directory): apps, org, read_only, exclude, profile.
A repo file's org is used only if your own mcp.toml allows it: repo_orgs = ["acme"] (top level).
Precedence: flags > .vall/mcp.toml > profile > explore; read_only and exclude add up (a repo file can't loosen them).
Explore tools stay available either way.`;

export async function mcp(argv: string[]) {
  const p = parse(argv, { bool: ["read-only", "check"], cmds: { "": "profile apps read-only check" } });
  if (has(p, "help")) return log(MCP_HELP);
  if (p._.length) return die(`vall mcp: unexpected ${p._[0]} (vall mcp --help)`, 2);
  const apps = str(p, "apps");
  const s = resolveSettings({ flags: { profile: str(p, "profile"), apps: apps ? apps.split(/[\s,]+/).filter(Boolean) : undefined,
    read_only: has(p, "read-only") ? true : undefined } });
  if (!process.env.VALL_ORG && s.org) process.env.VALL_ORG = s.org; // --org (main.ts) and VALL_ORG win over config files
  for (const w of s.warnings) info(`vall mcp: ${w}`);
  // --check: print what it would start with (for people, not agents), then exit
  if (has(p, "check")) return log(JSON.stringify({ apps: s.apps, org: process.env.VALL_ORG || null, readOnly: s.readOnly, exclude: s.exclude, profile: s.profile ?? null, from: s.sources, warnings: s.warnings, signedIn: signedIn() }, null, 2));
  if (!signedIn()) info("vall mcp: not signed in yet; tools will say so until you run `vall login`.");
  await serveStdio(s);
}
