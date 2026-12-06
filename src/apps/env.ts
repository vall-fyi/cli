// vall env: variables from vAll Env into processes, CI and .env files. Ported from the Go vall-env CLI (vall-public/env-cli).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse, has, str } from "../core/args";
import { api } from "../core/http";
import { die, log, table } from "../core/out";
import { exec, readText } from "../core/sys";

const help = (prog: string) => `${prog} <command> [-p project] [-e env]

  projects                          list projects
  envs                              the project's environments
  ls                                variables (secret values hidden)
  get KEY                           print one value
  set KEY=VALUE …                   create or update (secret; --config for plain config)
  set --generate N KEY              the server picks a random value (never shown)
  unset KEY …                       delete variables
  export                            the environment as a .env file
  import FILE                       import a .env file (- for stdin; --config imports as config)
  run -- CMD [ARGS …]               run a command with the variables injected
  whoami                            the credential's kind, scopes and limits

Project and env, highest first: -p/-e, VALL_ENV_PROJECT / VALL_ENV_ENV, .vall-env.json ({"project": "…", "env": "…"})
in this or a parent directory. Env defaults to dev.
Credentials: VALL_ENV_API_KEY or VALL_API_KEY (an API key from Env → Settings → API keys; CI, servers), else \`vall login\`.`;

type Var = { key: string; secret: boolean; value: string | null; version: number };
const enc = encodeURIComponent;
const list = <T>(x: any): T[] => (Array.isArray(x) ? x : x?.data ?? []);
function repoFile(): { project?: string; env?: string } {
  for (let d = resolve("."); ; d = dirname(d)) {
    const f = join(d, ".vall-env.json");
    if (existsSync(f)) { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return die(`${f} isn't valid JSON.`); } }
    if (dirname(d) === d) return {};
  }
}
const quote = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;

/** `vall env …`; also the whole of `vall-env` (src/env-main.ts), which passes prog = "vall-env". */
export async function env(argv: string[], prog = "vall env") {
  const HELP = help(prog);
  const p = parse(argv, { bool: ["config"], alias: { p: "project", e: "env" } });
  const [cmd, ...args] = p._;
  if (has(p, "help") || (!cmd && !p.rest)) return log(HELP);
  const file = repoFile();
  const project = str(p, "project") ?? process.env.VALL_ENV_PROJECT ?? file.project;
  const envName = str(p, "env") ?? process.env.VALL_ENV_ENV ?? file.env ?? "dev";
  const needProject = () => project ?? die('No project: pass -p, set VALL_ENV_PROJECT, or add "project" to .vall-env.json.', 2);
  const envPath = (suffix: string) => `/projects/${enc(needProject())}/envs/${enc(envName)}${suffix}`;
  const values = async () => {
    const m: Record<string, string> = {};
    for (const v of list<Var>(await api("env", "GET", envPath("/vars"), { query: { values: 1 } }))) if (v.value !== null && v.value !== undefined) m[v.key] = v.value;
    return m;
  };
  switch (cmd ?? "run") {
    case "whoami": {
      const w = await api("env", "GET", "/whoami");
      if (has(p, "json")) return log(JSON.stringify(w, null, 2));
      const sc = Object.entries(w.scopes ?? {}).filter(([, ok]) => ok).map(([s]) => s).sort();
      return log(`${w.actor}\nkind:    ${w.kind}\nscopes:  ${sc.join(", ")}\nproject: ${w.project || "*"}\nenv:     ${w.env || "*"}`);
    }
    case "projects": {
      const ps = list<{ slug: string; name: string }>(await api("env", "GET", "/projects"));
      return has(p, "json") ? log(JSON.stringify(ps, null, 2)) : table(ps.map((x) => [x.slug, x.name]));
    }
    case "envs": {
      const es = list<{ slug: string; protected: boolean }>(await api("env", "GET", `/projects/${enc(needProject())}/envs`));
      return has(p, "json") ? log(JSON.stringify(es, null, 2)) : table(es.map((e) => [e.slug, e.protected ? "protected" : ""]));
    }
    case "ls": {
      const vs = list<Var>(await api("env", "GET", envPath("/vars")));
      if (has(p, "json")) return log(JSON.stringify(vs, null, 2));
      return table(vs.map((v) => [v.key, v.secret ? "secret" : v.value ?? "config", `v${v.version}`]));
    }
    case "get": {
      if (args.length !== 1) return die(`${prog} get KEY`, 2);
      const v = await api<Var>("env", "GET", envPath(`/vars/${enc(args[0]!)}`));
      if (v.value === null || v.value === undefined) return die(`${args[0]}: value not readable with this credential.`);
      return log(v.value);
    }
    case "set": {
      if (!args.length) return die(`${prog} set KEY=VALUE … | ${prog} set --generate N KEY`, 2);
      const gen = Number(str(p, "generate") ?? 0);
      for (const a of args) {
        const i = a.indexOf("="), body: Record<string, unknown> = { secret: !has(p, "config") };
        if (gen > 0 && i >= 0) return die("--generate takes KEY, not KEY=VALUE", 2);
        if (gen > 0) body.generate = gen; else if (i < 0) return die(`${a}: expected KEY=VALUE`, 2); else body.value = a.slice(i + 1);
        const key = i < 0 ? a : a.slice(0, i);
        const r = await api("env", "PUT", envPath(`/vars/${enc(key)}`), { body });
        log(`${key} set (v${r.version})`);
      }
      return;
    }
    case "unset": {
      if (!args.length) return die(`${prog} unset KEY …`, 2);
      for (const k of args) { await api("env", "DELETE", envPath(`/vars/${enc(k)}`)); log(`${k} deleted`); }
      return;
    }
    case "export": {
      const m = await values();
      for (const k of Object.keys(m).sort()) log(`${k}=${quote(m[k]!)}`);
      return;
    }
    case "import": {
      if (args.length !== 1) return die(`${prog} import FILE (- for stdin)`, 2);
      const src = await readText(args[0]!).catch(() => die(`Can't read ${args[0]}.`));
      const r = await api("env", "POST", envPath("/import"), { body: { dotenv: src, secret: !has(p, "config") } });
      return log(`Imported ${r.imported} variables into ${project}/${envName}`);
    }
    case "run": {
      if (!p.rest?.length) return die(`${prog} run -- CMD [ARGS …]`, 2);
      const m = await values();
      process.exitCode = await exec(p.rest, { ...process.env, ...m }).catch((e) => die(`${p.rest![0]}: ${(e as Error).message}`, 127));
      return;
    }
    default: return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
  }
}
