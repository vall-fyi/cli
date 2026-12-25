// vall completion bash|zsh|fish: a completion script for commands and their subcommands (files after that). The lists are
// written into the script, so a Tab never runs vall. main.test checks every command is here.
import { die, log } from "../core/out";

export const SUBS: Record<string, string[]> = {
  login: [], logout: [], whoami: [], org: ["list", "use", "current"], orgs: [], apps: [], token: [], mcp: [], update: [],
  version: [], help: [], api: [], feedback: [], completion: ["bash", "zsh", "fish"],
  ci: ["rules", "add", "on", "off", "repin", "rm", "test"],
  cron: ["ls", "run", "projects", "sync", "exec"],
  env: ["projects", "envs", "ls", "get", "set", "seal", "unset", "export", "pull", "import", "run", "personal", "validate", "compare", "required", "init", "whoami"],
  files: ["upload", "ls", "get", "rm", "share", "request", "requests"],
  flags: ["projects", "list", "get", "create", "set", "eval", "stale", "schedule"],
  hooks: ["list", "listen", "exec", "tail", "replay"],
  links: ["shorten", "list", "get", "pause", "resume", "check", "seal", "delete", "stats", "campaigns", "export", "import", "receipt"],
  monitor: ["apply", "list", "test-alert"],
  notify: ["send", "get", "list", "destinations", "templates", "dead", "replay"],
  pass: ["ls", "get", "otp", "vaults", "members", "add", "edit", "rm", "mkvault", "share", "role", "unshare", "ssh-agent", "request", "save"],
  pilot: ["health", "browsers", "tabs", "open", "reload", "screenshot", "text", "click", "type", "picker", "route", "unroute", "frame", "send",
    "workflows", "run-workflow", "hosted", "runs", "trace", "console", "ask", "prompts", "prompt", "schedules", "schedule"],
  review: ["audit", "local", "show", "list", "audits", "findings", "repos"],
  shots: ["list"],
  tasks: ["projects", "list", "my", "show", "add", "move", "assign", "comment", "done", "archive", "archive-after", "restore"],
};
const GLOBAL = ["--org", "--json", "--help"];
const withSubs = () => Object.entries(SUBS).filter(([, s]) => s.length);

export function script(shell: string) {
  const cmds = Object.keys(SUBS).join(" ");
  if (shell === "bash") return `# vall completion (bash): source <(vall completion bash), or save it to ~/.local/share/bash-completion/completions/vall
_vall() {
  local cur=\${COMP_WORDS[COMP_CWORD]}
  COMPREPLY=()
  if [[ $cur == -* ]]; then COMPREPLY=($(compgen -W "${GLOBAL.join(" ")}" -- "$cur")); return; fi
  if [[ $COMP_CWORD -eq 1 ]]; then COMPREPLY=($(compgen -W "${cmds}" -- "$cur")); return; fi
  if [[ $COMP_CWORD -eq 2 ]]; then
    case \${COMP_WORDS[1]} in
${withSubs().map(([c, s]) => `      ${c}) COMPREPLY=($(compgen -W "${s.join(" ")}" -- "$cur"));;`).join("\n")}
    esac
  fi
}
complete -o default -F _vall vall
`;
  if (shell === "zsh") return `#compdef vall
# vall completion (zsh): source <(vall completion zsh) after compinit, or save it as _vall in a directory on $fpath
_vall() {
  if [[ $words[CURRENT] == -* ]]; then compadd -- ${GLOBAL.join(" ")}; return; fi
  if (( CURRENT == 2 )); then compadd -- ${cmds}; return; fi
  if (( CURRENT == 3 )); then
    case $words[2] in
${withSubs().map(([c, s]) => `      ${c}) compadd -- ${s.join(" ")}; return;;`).join("\n")}
    esac
  fi
  _files
}
if [[ $funcstack[1] == _vall ]]; then _vall "$@"; else compdef _vall vall; fi
`;
  if (shell === "fish") return `# vall completion (fish): vall completion fish > ~/.config/fish/completions/vall.fish
complete -c vall -n "__fish_use_subcommand" -f -a "${cmds}"
${withSubs().map(([c, s]) => `complete -c vall -n "__fish_seen_subcommand_from ${c}; and test (count (commandline -opc)) -eq 2" -f -a "${s.join(" ")}"`).join("\n")}
complete -c vall -l org -r -d "run in another org"
complete -c vall -l json -d "print raw JSON"
complete -c vall -l help -d "help"
`;
  return die("vall completion bash|zsh|fish", 2);
}

export async function completion(argv: string[]) {
  const [shell] = argv;
  if (!shell || shell === "-h" || shell === "--help")
    return log("vall completion bash|zsh|fish\n\nPrints a completion script for commands and subcommands.\n  bash: source <(vall completion bash)   (or save to ~/.local/share/bash-completion/completions/vall)\n  zsh:  source <(vall completion zsh)    (after compinit)\n  fish: vall completion fish > ~/.config/fish/completions/vall.fish");
  process.stdout.write(script(shell));
}
