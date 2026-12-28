// vall env: variables from vAll Env into processes, CI and .env files. Ported from the Go vall-env CLI (vall-public/env-cli) and
// the legacy envs CLI (offline cache, hidden prompt, export formats).
import { chmodSync, existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { parse, has, str } from "../core/args";
import { api, appUrl, errorText, request, Unreachable } from "../core/http";
import { envKey, oidcMode } from "../core/auth";
import { CliError, die, info, json, log, table } from "../core/out";
import { exec, promptHidden, promptLine, readExact, run } from "../core/sys";
import * as cache from "./env-cache";

const help = (prog: string) => `${prog} <command> [-p project] [-e env]

  projects                          list projects (vall-keys: the org's provider keys, marked system)
  envs                              the project's environments
  ls [-v]                           variables (-v/--values: with secret values, audited)
  get KEY                           print one value
  set KEY=VALUE …                   create or update. A new one is a secret, an existing one stays what it is (--config or --secret changes that)
  set KEY                           the value from a hidden prompt, or stdin when piped (keeps it out of shell history)
  set --generate N KEY              the server picks a random value (never shown)
  set --sealed KEY …                seal it: only the CLI and API keys read it from then on (never a browser)
  set --folder F KEY=VALUE …        put it in folder F ("" = top level)
  set --dynamic APP KEY             a dynamic secret: every read (run, pull, get) gets a fresh vAll API key for APP, made for
    [--ttl 1h] [--scopes S,S]       whoever reads it (--ttl 5m–24h, default 1h; --scopes APP:… scopes); never stored
  seal KEY …                        seal existing secrets (can't be undone)
  unset KEY …                       delete variables
  export|pull [-f FORMAT] [-o FILE] the environment as dotenv (default), shell (eval "$(…)"), json, yaml, docker (--env-file) or example (keys only);
                                    -o writes FILE (0600; --force to replace) and adds it to .gitignore in a git repo
  import FILE                       import a .env file (- for stdin); new ones are secrets, existing ones stay what they are (--config or --secret for all)
  run [--no-cache] -- CMD [ARGS …]  run a command with the variables injected
    --watch [--interval S]          restart it when a value changes or a dynamic secret is about to run out (checks every S seconds, default 15, min 5)
  personal [ls | set KEY=VALUE … [--config|--secret] | rm KEY …]   your own overrides on top of this environment (unprotected ones)
  validate                          required keys this environment lacks (exit 1 if any)
  compare [ENV …]                   which keys each environment has and whether values match (never shows values)
  required [add KEY [--envs a,b] | rm KEY]   the project's required keys
  init [-p project] [-e env]        write .vall-env.json here (asks when -p is left out)
  whoami                            the credential's kind, scopes and limits
  --reason "…"                      for get, ls -v, export, run in an environment that asks why secrets are read
  --folder F                        ls, export, run: only folder F and the folders under it (like api or api/stripe)
  --personal                        ls, export, run: your personal overrides on top (or "personal": true in .vall-env.json)

Project and env, highest first: -p/-e, VALL_ENV_PROJECT / VALL_ENV_ENV, .vall-env.json ({"project": "…", "env": "…"})
in this or a parent directory. Env defaults to dev.
Credentials: --oidc (CI: the pipeline's identity token, exchanged at accounts; Org → CI access), VALL_ENV_API_KEY or
VALL_API_KEY (an API key from Env → Settings → API keys), else \`vall login\`.
Offline: with an API key, run and export keep an encrypted copy of the values and use it when Env can't be reached
(VALL_ENV_CACHE_TTL, default 72h, 0 = off; VALL_ENV_CACHE_DIR; --no-cache).`;

type Var = { key: string; secret: boolean; sealed?: boolean; value: string | null; version: number; folder?: string; personal?: number; dynamic?: { ttl?: number } };
/** An environment that needs approval answers a change with a request: say it waits, never that it's done. */
const waits = (r: any, key: string) => r?.pending === true && (info(`${key}: waiting for approval (request ${r.request?.id ?? r.request ?? "?"}); nothing changed yet`), true);
const kindOf = (v: Var) => (v.sealed ? "sealed" : v.secret ? "secret" : "config");
const enc = encodeURIComponent;
const secretIn = async () => (await readExact("-")) ?? die("The value isn't UTF-8 text, so it would be stored damaged. Encode it first, for example with base64.");
const list = <T>(x: any): T[] => (Array.isArray(x) ? x : x?.data ?? []);
const SYSTEM = "vall-keys";
function repoFile(): { project?: string; env?: string; personal?: boolean; folder?: string } {
  for (let d = resolve("."); ; d = dirname(d)) {
    const f = join(d, ".vall-env.json");
    if (existsSync(f)) { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return die(`${f} isn't valid JSON.`); } }
    if (dirname(d) === d) return {};
  }
}
/** A value in a .env file. Double quotes, as before; with $ ` " a backslash or a line break (`source` keeps the \\n of double quotes: no key) single quotes, where Compose, dotenv, Node, `source` and Env's
 *  import all take every character as it is, line breaks too. (dotenv and Node don't take the escapes in double quotes back: JSON came out broken.)
 *  A backslash at the end stays in double quotes: python-dotenv takes \' for a quote and loses the lines after it. With a ' as well only double
 *  quotes are left, whose escapes Compose, `source`, Python and Env read; \` only `source` and Env (without it `source` would run what stands there). */
const quote = (v: string) => !/['\r]/.test(v) && (/[$`]/.test(v) || (/["\\\n]/.test(v) && !v.endsWith("\\"))) ? `'${v}'`
  : `"${v.replace(/[\\"$`]/g, "\\$&").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
const shq = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
/** A value from a hidden prompt or stdin. Empty is refused: in CI it is a command before the pipe that failed. */
const typedIn = async (key: string) => (process.stdin.isTTY ? await promptHidden(`${key} (hidden): `) : (await secretIn()).replace(/\r?\n$/, ""))
  || die(`No value came in for ${key}: nothing was stored. ${key}= stores an empty one.`);
/** FILE goes into the repo's .gitignore unless git already ignores it. */
function gitignore(file: string) {
  let root = dirname(resolve(file));
  while (!existsSync(join(root, ".git"))) { if (dirname(root) === root) return; root = dirname(root); }
  if (run(["git", "-C", root, "check-ignore", "-q", resolve(file)]).ok) return;
  const rel = "/" + relative(root, resolve(file)).split("\\").join("/"), gi = join(root, ".gitignore");
  const cur = existsSync(gi) ? readFileSync(gi, "utf8") : "";
  if (cur.split(/\r?\n/).some((l) => l.trim() === rel || l.trim() === rel.slice(1))) return;
  appendFileSync(gi, `${cur && !cur.endsWith("\n") ? "\n" : ""}${rel}\n`);
  info(`Added ${rel} to ${relative(".", gi) || ".gitignore"}`);
}

/** `vall env …`; also the whole of `vall-env` (src/env-main.ts), which passes prog = "vall-env". */
export async function env(argv: string[], prog = "vall env") {
  const HELP = help(prog);
  const p = parse(argv, { bool: ["config", "secret", "values", "force", "no-cache", "no-gitignore", "sealed", "watch", "personal"], alias: { p: "project", e: "env", v: "values", f: "format", o: "out" }, common: "project env",
    cmds: { "projects envs seal unset validate compare whoami": "", ls: "values reason folder personal", get: "reason", set: "config secret generate sealed folder dynamic ttl scopes", "export pull": "format out force no-gitignore reason folder personal no-cache",
      import: "config secret", run: "no-cache watch interval reason folder personal", personal: "config secret", required: "envs", init: "force", "": "no-cache watch interval reason folder personal" } });
  const [cmd, ...args] = p._;
  if (has(p, "help") || (!cmd && !p.rest)) return log(HELP);
  const file = repoFile();
  const project = str(p, "project") ?? process.env.VALL_ENV_PROJECT ?? file.project;
  const envName = str(p, "env") ?? process.env.VALL_ENV_ENV ?? file.env ?? "dev";
  const folder = str(p, "folder") ?? file.folder;
  const personal = has(p, "personal") || file.personal === true;
  // query additions for ls/export/run (and the --watch poll): a folder, your personal overrides
  const scope = { folder: folder || undefined, personal: personal ? 1 : undefined };
  const needProject = () => project ?? die('No project: pass -p, set VALL_ENV_PROJECT, or add "project" to .vall-env.json.', 2);
  const envPath = (suffix: string) => `/projects/${enc(needProject())}/envs/${enc(envName)}${suffix}`;
  // vall-keys (the org's provider keys for vAll apps) is managed by vAll: say so instead of showing a bare 403.
  const managed = (what: string) => die(`${SYSTEM} is managed by vAll (the org's provider keys for vAll apps, one environment per app): ${what}. `
    + `Set or remove single keys (\`${prog} set|unset -p ${SYSTEM} -e <app> KEY\`), or use the app's Settings → Providers.`, 4);
  const sys = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); } catch (e) {
      if (project === SYSTEM && e instanceof CliError && /managed by vAll/.test(e.message)) return managed(e.message.replace(/^.*managed by vAll: /, ""));
      throw e;
    }
  };
  // use: what the values are for (the environment's policies may refuse export or showing; runtime-only allows run only)
  // fresh: only from the server (--watch: with values from the copy the change would count as seen)
  const values = async (use: "run" | "export" = "run", fresh = false) => {
    const key = !oidcMode() && envKey("env");
    const w = key && !has(p, "no-cache") ? { url: appUrl("env"), project: needProject(), env: envName + (folder ? `#folder=${folder}` : "") + (personal ? "#personal" : ""), key } : null;
    const offline = (why: string) => { const c = w && !fresh && cache.read(w); if (!c) return null; info(`${prog}: ${why}; using cached values from ${cache.ago(c.age)} ago`); return c.vars; };
    let res: Response;
    try { res = await request("env", "GET", envPath("/vars"), { query: { values: 1, use, reason: str(p, "reason"), ...scope } }); }
    catch (e) { if (e instanceof Unreachable) { const c = offline(e.message); if (c) return c; } throw e; }
    if (!res.ok) {
      if (w && [401, 403, 404].includes(res.status)) cache.wipe(w); // revoked or no access: don't keep serving old secrets
      if (res.status >= 500) { const c = offline(`env: HTTP ${res.status}`); if (c) return c; }
      return die(await errorText("env", res), res.status === 401 || res.status === 403 ? 4 : 1);
    }
    const m: Record<string, string> = {};
    for (const v of list<Var>(await res.json())) if (v.value !== null && v.value !== undefined) m[v.key] = v.value;
    // the environment says no local cache (policy), or values are dynamic (they expire): keep none
    if (w) { if (res.headers.get("x-vall-env-cache") === "off") cache.wipe(w); else cache.write(w, m); }
    return m;
  };
  // Not said = not sent: Env keeps a config a config; a new one is a secret.
  if (has(p, "config") && has(p, "secret")) return die("--config or --secret, not both.", 2);
  const kind = has(p, "config") ? false : has(p, "secret") ? true : undefined;
  switch (cmd ?? "run") {
    case "whoami": {
      const w = await api("env", "GET", "/whoami");
      if (has(p, "json")) return log(JSON.stringify(w, null, 2));
      const sc = Object.entries(w.scopes ?? {}).filter(([, ok]) => ok).map(([s]) => s).sort();
      return log(`${w.actor}\nkind:    ${w.kind}\nscopes:  ${sc.join(", ")}\nproject: ${w.project || "*"}\nenv:     ${w.env || "*"}`);
    }
    case "projects": {
      const ps = list<{ slug: string; name: string; system?: boolean }>(await api("env", "GET", "/projects"));
      return has(p, "json") ? log(JSON.stringify(ps, null, 2)) : table(ps.map((x) => [x.slug, x.name, x.system ? "system (managed by vAll)" : ""]));
    }
    case "envs": {
      const es = list<{ slug: string; protected: boolean }>(await api("env", "GET", `/projects/${enc(needProject())}/envs`));
      return has(p, "json") ? log(JSON.stringify(es, null, 2)) : table(es.map((e) => [e.slug, e.protected ? "protected" : ""]));
    }
    case "ls": {
      const vs = list<Var>(await api("env", "GET", envPath("/vars"), { query: { values: has(p, "values") ? 1 : undefined, use: has(p, "values") ? "show" : undefined, reason: has(p, "values") ? str(p, "reason") : undefined, ...scope } }));
      if (has(p, "json")) return log(JSON.stringify(vs, null, 2));
      const tag = (v: Var) => [v.folder ?? "", v.personal ? "personal" : ""].filter(Boolean).join(" ");
      if (has(p, "values")) return table(vs.map((v) => [v.key, kindOf(v), `v${v.version}`, v.value ?? "", tag(v)]));
      return table(vs.map((v) => [v.key, v.secret ? kindOf(v) : v.value ?? "config", `v${v.version}`, tag(v)]));
    }
    case "get": {
      if (args.length !== 1) return die(`${prog} get KEY`, 2);
      const v = await api<Var>("env", "GET", envPath(`/vars/${enc(args[0]!)}`), { query: { reason: str(p, "reason") } });
      if (v.value === null || v.value === undefined) return die(`${args[0]}: value not readable with this credential.`);
      return has(p, "json") ? json(v) : log(v.value);
    }
    case "set": {
      if (!args.length) return die(`${prog} set KEY=VALUE … | ${prog} set KEY (prompt or stdin) | ${prog} set --generate N KEY`, 2);
      // "--generate 32x" or an empty one was no --generate: the value came from stdin, an empty one in CI
      if (!/^\d{1,6}$/.test(str(p, "generate") ?? "0")) return die("--generate takes a length, like 32.", 2);
      const gen = Number(str(p, "generate") ?? 0);
      const bare = args.filter((a) => !a.includes("="));
      if (!gen && bare.length && args.length > 1) return die(`${bare[0]}: expected KEY=VALUE (a bare KEY reads its value from a prompt or stdin, one at a time)`, 2);
      const done: unknown[] = [], J = has(p, "json");
      for (const a of args) {
        const i = a.indexOf("="), body: Record<string, unknown> = { secret: kind };
        if (has(p, "sealed")) { if (has(p, "config")) return die("--sealed is for secrets, not --config", 2); body.sealed = true; }
        if (gen > 0 && i >= 0) return die("--generate takes KEY, not KEY=VALUE", 2);
        if (str(p, "dynamic") !== undefined) {
          if (i >= 0 || gen || has(p, "config")) return die("--dynamic takes KEY (Env makes the value on every read)", 2);
          const t = str(p, "ttl"), m = t ? /^(\d+)([smh]?)$/.exec(t) : null;
          if (t && !m) return die("--ttl: like 30m, 1h or 3600", 2);
          body.dynamic = { app: str(p, "dynamic"), scopes: (str(p, "scopes") ?? "").split(",").map((x) => x.trim()).filter(Boolean),
            ...(m ? { ttl: Number(m[1]) * ({ s: 1, m: 60, h: 3600 } as Record<string, number>)[m[2] || "s"]! } : {}) };
          const r = await sys(() => api("env", "PUT", envPath(`/vars/${enc(a)}`), { body }));
          if (J) done.push(r); else if (!waits(r, a)) log(`${a} set (v${r.version}, dynamic ${str(p, "dynamic")} key)`);
          continue;
        }
        if (str(p, "folder") !== undefined) body.folder = str(p, "folder");
        if (gen > 0) body.generate = gen;
        else if (i >= 0) body.value = a.slice(i + 1);
        else body.value = await typedIn(a);
        const key = i < 0 ? a : a.slice(0, i);
        const r = await sys(() => api("env", "PUT", envPath(`/vars/${enc(key)}`), { body }));
        if (J) done.push(r); else if (!waits(r, key)) log(`${key} set (v${r.version}${r.sealed ? ", sealed" : ""})`);
      }
      if (J) json(done.length === 1 ? done[0] : done);
      return;
    }
    case "seal": {
      if (!args.length) return die(`${prog} seal KEY …`, 2);
      const done: unknown[] = [];
      for (const k of args) {
        const r = await sys(() => api("env", "POST", envPath(`/vars/${enc(k)}/seal`)));
        if (has(p, "json")) done.push({ key: k, ...r }); else log(r.changed === false ? `${k} was sealed already` : `${k} sealed`);
      }
      if (has(p, "json")) json(done.length === 1 ? done[0] : done);
      return;
    }
    case "unset": {
      if (!args.length) return die(`${prog} unset KEY …`, 2);
      const gone: string[] = [], pending: string[] = [];
      for (const k of args) {
        const r = await sys(() => api("env", "DELETE", envPath(`/vars/${enc(k)}`)));
        (r?.pending ? pending : gone).push(k);
        if (!has(p, "json") && !waits(r, k)) log(`${k} deleted`);
      }
      if (has(p, "json")) json({ deleted: gone, ...(pending.length ? { pending } : {}) });
      return;
    }
    case "pull":
    case "export": {
      const fmt = str(p, "format") ?? "dotenv", out = str(p, "out");
      if (!["dotenv", "shell", "json", "yaml", "docker", "example"].includes(fmt)) return die(`--format: dotenv, shell, json, yaml, docker or example`, 2);
      if (out && existsSync(out) && !has(p, "force")) return die(`${out} exists: pass --force to replace it.`, 2);
      let text: string;
      if (fmt === "example") { // keys only: no secret read needed
        const [vs, chk] = await Promise.all([api<any>("env", "GET", envPath("/vars")), api<{ required: string[] }>("env", "GET", envPath("/validate")).catch(() => ({ required: [] }))]);
        text = [...new Set([...list<Var>(vs).map((v) => v.key), ...(chk.required ?? [])])].sort().map((k) => `${k}=\n`).join("");
      } else {
        const m = await values("export"), ks = Object.keys(m).sort();
        // docker: an --env-file (KEY=value, no quotes, one line each), so values with a line break can't go there
        const multi = fmt === "docker" ? ks.filter((k) => /[\r\n]/.test(m[k]!)) : [];
        if (multi.length) return die(`--format docker: ${multi.join(", ")} span${multi.length === 1 ? "s" : ""} several lines, which an --env-file can't hold; use dotenv or json.`, 2);
        text = fmt === "json" ? JSON.stringify(Object.fromEntries(ks.map((k) => [k, m[k]])), null, 2) + "\n"
          : fmt === "yaml" ? ks.map((k) => `${k}: ${JSON.stringify(m[k])}\n`).join("") // JSON strings are valid YAML double-quoted scalars
          : fmt === "docker" ? ks.map((k) => `${k}=${m[k]}\n`).join("")
          : ks.map((k) => (fmt === "shell" ? `export ${k}=${shq(m[k]!)}` : `${k}=${quote(m[k]!)}`) + "\n").join("");
      }
      if (!out) return void process.stdout.write(text);
      if (existsSync(out) && out !== "/dev/stdout") try { chmodSync(out, 0o600); } catch {} // mode below counts only for a new file: a 0644 .env kept being readable by everyone
      writeFileSync(out, text, { mode: 0o600 });
      if (!has(p, "no-gitignore") && fmt !== "example") gitignore(out);
      return info(`Wrote ${out}`);
    }
    case "import": {
      if (args.length !== 1) return die(`${prog} import FILE (- for stdin)`, 2);
      if (project === SYSTEM) return managed("a .env file can't be imported into it");
      const src = await readExact(args[0]!).catch(() => die(`Can't read ${args[0]}.`)) ?? die(`${args[0] === "-" ? "The input" : args[0]} isn't UTF-8 text: save it as UTF-8. Nothing was imported.`);
      const r = await api("env", "POST", envPath("/import"), { body: { dotenv: src, secret: kind } });
      return has(p, "json") ? json(r) : log(`Imported ${r.imported} variables into ${project}/${envName}`);
    }
    case "run": {
      if (!p.rest?.length) return die(`${prog} run [--no-cache] [--watch [--interval S]] -- CMD [ARGS …]`, 2);
      const m = await values();
      if (!has(p, "watch")) {
        process.exitCode = await exec(p.rest, { ...process.env, ...m }).catch((e) => die(`${p.rest![0]}: ${(e as Error).message}`, 127));
        return;
      }
      const secs = Number(str(p, "interval") ?? 15);
      if (!Number.isFinite(secs) || secs < 5) return die("--interval: 5 seconds or more", 2);
      // only key names and versions are polled (no values, nothing audited); values are read again only after a change
      const due = renewal(secs * 1000);
      const stamp = async () => { const all = list<Var>(await api("env", "GET", envPath("/vars"), { query: scope }));
        return `${due.round(all.map((v) => v.dynamic?.ttl))} ${all.map((v) => `${v.key}@${v.version}${v.personal ? `+${v.personal}` : ""}`).sort().join(",")}`; };
      process.exitCode = await watchRun(p.rest, m, secs * 1000, stamp, async () => { const next = await values("run", true); due.got(); return next; }, prog);
      return;
    }
    case "personal": {
      const [sub = "ls", ...rest] = args;
      if (sub === "ls") {
        const r = list<{ key: string; secret: boolean; version: number; value?: string }>(await api("env", "GET", envPath("/personal")));
        return has(p, "json") ? log(JSON.stringify(r, null, 2)) : table(r.map((x) => [x.key, x.secret ? "secret" : x.value ?? "", `v${x.version}`]));
      }
      if (sub === "rm") {
        if (!rest.length) return die(`${prog} personal rm KEY …`, 2);
        for (const k of rest) { await api("env", "DELETE", envPath(`/personal/${enc(k)}`)); if (!has(p, "json")) log(`your override of ${k} removed`); }
        if (has(p, "json")) json({ deleted: rest });
        return;
      }
      if (sub !== "set" || !rest.length) return die(`${prog} personal [ls | set KEY=VALUE … [--config] | rm KEY …]`, 2);
      const done: unknown[] = [];
      for (const a of rest) {
        const i = a.indexOf("=");
        const value = i >= 0 ? a.slice(i + 1) : await typedIn(a);
        const key = i < 0 ? a : a.slice(0, i);
        const r = await api("env", "PUT", envPath(`/personal/${enc(key)}`), { body: { value, secret: kind } });
        if (has(p, "json")) done.push(r); else log(`your override of ${key} set (v${r.version}); use it with --personal`);
      }
      if (has(p, "json")) json(done.length === 1 ? done[0] : done);
      return;
    }
    case "validate": {
      const r = await api<{ ok: boolean; required: string[]; missing: string[] }>("env", "GET", envPath("/validate"));
      if (has(p, "json")) log(JSON.stringify(r, null, 2));
      else if (r.ok) log(`${needProject()}/${envName}: all ${r.required.length} required key${r.required.length === 1 ? "" : "s"} set`);
      else info(`${needProject()}/${envName} lacks ${r.missing.length} required key${r.missing.length === 1 ? "" : "s"}: ${r.missing.join(", ")}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case "compare": {
      type C = { envs: { slug: string }[]; keys: { key: string; required: string[] | null; same: boolean | null; envs: Record<string, { secret: boolean; version: number; group: number | null } | null> }[] };
      const r = await api<C>("env", "GET", `/projects/${enc(needProject())}/compare`, { query: { envs: args.join(",") || undefined } });
      if (has(p, "json")) return log(JSON.stringify(r, null, 2));
      const es = r.envs.map((e) => e.slug), L = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      const cell = (k: C["keys"][0], e: string) => { const x = k.envs[e]; if (!x) return k.required && (!k.required.length || k.required.includes(e)) ? "MISSING" : "-";
        return `v${x.version}${x.group === null ? " ?" : k.same === false ? ` ${L[(x.group - 1) % 26]}` : ""}`; };
      table(r.keys.map((k) => [k.key + (k.required ? " *" : ""), ...es.map((e) => cell(k, e)), k.same === false ? "differs" : ""]), ["KEY", ...es, ""]);
      return info("* required · same letter = same value · ? = a secret you can't read there · values are never shown");
    }
    case "required": {
      const base = `/projects/${enc(needProject())}/required`;
      const [sub, key] = args;
      if (!sub || sub === "ls") {
        const r = await api<{ key: string; envs: string[] }[]>("env", "GET", base);
        return has(p, "json") ? log(JSON.stringify(r, null, 2)) : table(r.map((x) => [x.key, x.envs.length ? x.envs.join(",") : "every environment"]));
      }
      if (!key || !["add", "rm"].includes(sub)) return die(`${prog} required [add KEY [--envs a,b] | rm KEY]`, 2);
      if (project === SYSTEM) return managed("it has no required keys");
      if (sub === "rm") { await api("env", "DELETE", `${base}/${enc(key)}`); return has(p, "json") ? json({ key, required: false }) : log(`${key} is no longer required`); }
      const envs = (str(p, "envs") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      await api("env", "PUT", `${base}/${enc(key)}`, { body: { envs } });
      return has(p, "json") ? json({ key, required: true, envs }) : log(`${key} required in ${envs.length ? envs.join(", ") : "every environment"}`);
    }
    case "init": {
      const f = join(resolve("."), ".vall-env.json");
      if (existsSync(f) && !has(p, "force")) return die(`${f} exists: pass --force to replace it.`, 2);
      let pr = str(p, "project"), ev = str(p, "env");
      if (!pr) {
        if (!process.stdin.isTTY) return die(`${prog} init -p PROJECT [-e ENV] (no terminal to ask on)`, 2);
        const ps = list<{ slug: string; name: string; system?: boolean }>(await api("env", "GET", "/projects")).filter((x) => !x.system);
        if (!ps.length) return die("No projects yet: create one at " + appUrl("env"));
        ps.forEach((x, i) => info(`  ${i + 1}. ${x.slug}${x.name !== x.slug ? `  (${x.name})` : ""}`));
        const n = Number(await promptLine(`Project [1-${ps.length}]: `));
        pr = ps[n - 1]?.slug ?? die("No such project.", 2);
      }
      if (!ev && process.stdin.isTTY) {
        const es = list<{ slug: string }>(await api("env", "GET", `/projects/${enc(pr)}/envs`)).map((e) => e.slug);
        ev = (await promptLine(`Environment (${es.join(", ")}) [${es.includes("dev") ? "dev" : es[0]}]: `)) || (es.includes("dev") ? "dev" : es[0]);
      }
      writeFileSync(f, JSON.stringify({ project: pr, env: ev ?? "dev" }, null, 2) + "\n");
      return log(`Wrote .vall-env.json (${pr}/${ev ?? "dev"}): commit it; it holds no secrets.`);
    }
    default: return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
  }
}

/** Dynamic secrets (a database user, a vAll key) stop working after their ttl though their version stays: `round` goes up when the shortest
 *  of them has a fifth of its time left, or would run out before the next check. `got`: new values are here. */
export function renewal(everyMs: number, now = Date.now) {
  let since = now(), n = 0;
  return { got: () => { since = now(); }, round: (ttls: (number | undefined)[]) => {
    const ttl = Math.min(...ttls.filter((s): s is number => !!s)) * 1000; // none: Infinity
    if (now() >= since + Math.min(ttl * 0.8, ttl - everyMs)) n++;
    return n;
  } };
}
/** `run --watch`: runs CMD and restarts it (SIGTERM, then SIGKILL after 10 s) when the environment's keys or versions change and the
 *  values differ. Ctrl-C/SIGTERM go to the child and end the watch; the child ending by itself ends it too (its exit code). */
export function watchRun(cmd: string[], first: Record<string, string>, everyMs: number, stamp: () => Promise<string>, fetchValues: () => Promise<Record<string, string>>, prog: string): Promise<number> {
  return new Promise((resolve) => {
    let vals = first, last: string | null = null, child: ChildProcess, restarting = false, busy = false, done = false, failing = false;
    const n: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
    const finish = (code: number) => {
      if (done) return;
      done = true; clearInterval(timer);
      for (const [sig, h] of handlers) process.off(sig, h);
      resolve(code);
    };
    const start = () => {
      child = spawn(cmd[0]!, cmd.slice(1), { stdio: "inherit", env: { ...process.env, ...vals } });
      child.on("error", (e) => { info(`${cmd[0]}: ${e.message}`); finish(127); });
      child.on("exit", (code, sig) => {
        if (restarting) { restarting = false; start(); return; }
        finish(code ?? 128 + (sig ? n[sig] ?? 1 : 1));
      });
    };
    const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((sig) => [sig, () => { restarting = false; try { child.kill(sig); } catch {} }] as const);
    for (const [sig, h] of handlers) process.on(sig, h);
    const tick = async () => {
      if (busy || restarting || done) return;
      busy = true;
      try {
        const s = await stamp();
        if (failing) { info(`${prog}: Env reachable again, watching`); failing = false; }
        if (last === null) { last = s; return; }
        if (s === last) return;
        const next = await fetchValues();
        last = s; // only once the new values are here: a failed read is tried again on the next check
        if (JSON.stringify(next) === JSON.stringify(vals)) return;
        vals = next;
        info(`${prog}: values changed, restarting ${cmd[0]}`);
        restarting = true;
        child.kill("SIGTERM");
        const pid = child.pid;
        setTimeout(() => { if (restarting && child.pid === pid) try { child.kill("SIGKILL"); } catch {} }, 10_000).unref();
      } catch (e) {
        if (!failing) info(`${prog}: can't check for changes (${(e as Error).message}); still watching`);
        failing = true;
      } finally { busy = false; }
    };
    const timer = setInterval(tick, everyMs);
    start();
    void tick(); // baseline
  });
}
