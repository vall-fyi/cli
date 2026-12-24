#!/usr/bin/env bun
// vall: one command line for every vAll app. Each app is a subcommand; `vall api` reaches any app through its /openapi.json.
import { apps, login, logout, org, whoami } from "./commands/account";
import { apiCmd } from "./commands/api";
import { ci } from "./commands/ci";
import { completion } from "./commands/completion";
import { feedback } from "./commands/feedback";
import { mcp, token } from "./commands/mcp";
import { update } from "./commands/update";
import { cron } from "./apps/cron";
import { env } from "./apps/env";
import { files } from "./apps/files";
import { flags } from "./apps/flags";
import { hooks } from "./apps/hooks";
import { links } from "./apps/links";
import { monitor } from "./apps/monitor";
import { notify } from "./apps/notify";
import { pass } from "./apps/pass";
import { pilot } from "./apps/pilot";
import { review } from "./apps/review";
import { shots } from "./apps/shots";
import { tasks } from "./apps/tasks";
import { crashed, takeOidcFlag, takeOrgFlag, UsageError } from "./core/args";
import { CliError, finish, info, log } from "./core/out";
import { VERSION } from "./version";

const HELP = `vall ${VERSION}: one command line for every vAll app

Account
  login                 sign in through your browser (vall login --no-browser on servers)
  logout                sign out on this machine
  whoami                who and which org commands act as
  org list | use <org>  your organizations; pick the one commands act in
  apps                  every vAll app
  token                 a fresh 1-hour access token (stdout only)         curl -H "Authorization: Bearer $(vall token)" …
  mcp                   MCP server for Claude Code, Codex, …              claude mcp add vall -- vall mcp
  ci                    CI access rules (OIDC; owners, admins)           vall ci rules

Apps
  cron                  jobs, heartbeats, crontab sync, wrap a command  vall cron exec db-backup -- ./backup.sh
  env                   variables into processes, CI and .env files      vall env run -- npm start
  files                 upload any size, share, upload requests           vall files upload big.iso --link
  flags                 feature flags                                    vall flags set new-ui on -p web
  hooks                 forward live webhooks to localhost               vall hooks listen hk_… --forward http://localhost:3000
  links                 short links, stats, receipts                     vall links shorten https://example.com --tags launch
  monitor               uptime checks as code                            vall monitor apply -f checks.yaml
  notify                send notifications, see where they went          vall notify send "Deploy finished" -s low --wait
  pass                  read secrets (decrypted locally)                 vall pass get "Work/GitHub"
  pilot                 drive your Chrome through the Pilot extension    vall pilot text --tab 12
  review                AI review of a pull request, repo audits, gates  vall review owner/repo 42 --gate major
  shots                 screenshots and PDFs of pages                    vall shots https://example.com --full
  tasks                 projects and tasks                               vall tasks list -p NTS
  api                   any app's API                                    vall api tasks GET /tasks -q status=Review

Other
  completion            shell completion (bash, zsh, fish)                source <(vall completion bash)
  feedback              tell us what is broken or missing                vall feedback "I can't rename a layer" --app image
  update                install the latest vall
  version               print the version

Global: --org <handle> (or VALL_ORG) runs one command in another org; --json prints raw JSON.
CI: vall login --oidc --org <handle> (or both on one command): the pipeline's identity token, no stored secret (accounts → Org → CI access).
Servers: VALL_API_KEY (or VALL_<APP>_API_KEY), an API key from the app's settings; it belongs to one org and app.
Docs: https://vall.fyi/docs/platform/cli`;

export const COMMANDS: Record<string, (argv: string[]) => Promise<unknown>> = {
  login, logout, whoami, ci, org, orgs: (a) => org(["list", ...a]), apps, api: apiCmd, feedback, update, token, mcp, completion,
  cron, env, files, flags, hooks, links, monitor, notify, pass, pilot, review, shots, tasks,
  version: async () => log(VERSION), help: async () => log(HELP),
};

export async function main(argv: string[]) {
  // --org works anywhere on the line (before "--"), for every command
  if (argv[0] !== "login") {
    const a = takeOrgFlag(argv);
    if (!a) { info("vall: --org needs a handle"); return 2; }
    argv = takeOidcFlag(a);
  }
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help") { log(HELP); return 0; }
  if (cmd === "-v" || cmd === "--version") { log(VERSION); return 0; }
  const run = COMMANDS[cmd];
  if (!run) { info(`vall: unknown command "${cmd}". Other apps: vall api ${cmd} (vall help lists commands).`); return 2; }
  try {
    await run(rest);
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  } catch (e) {
    if (e instanceof CliError) { info(`vall: ${e.message}`); return e.code; }
    if (e instanceof UsageError) { info(`vall: ${e.message}`); return 2; }
    return crashed("vall", e);
  }
}

if (import.meta.main) await finish(await main(process.argv.slice(2)));
