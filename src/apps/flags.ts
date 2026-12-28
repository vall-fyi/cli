// vall flags: feature flags. Folded in from vall-public/flags-sdk/js/cli.mjs (the npm SDK keeps its own `vall-flags` bin).
import { parse, has, str, whole } from "../core/args";
import { api } from "../core/http";
import { die, json, log, table } from "../core/out";

const HELP = `vall flags <command> [-p project] [-e env]

  projects                              projects (from Env) and their environments
  list                                  flags of the project with their state per environment
  get <key>                             one flag in every environment
  create <key> [--type boolean|string|number|json] [--default v] [--description d]
  set <key> on|off|<value> [--value V] [--rollout N]   --value: always a value, also "on" or "off" of a string flag
      [--rollout-by attr] [--note text]
  eval [key] [-c/--ctx attr=value …] [--context '{"userId":"u1"}']
  stale [--days 30]                     flags that serve one value to everyone
  schedule <key> on|off|<value> --at <time, like 2027-06-01T09:00:00Z> [--note text]

Project: -p or VALL_FLAGS_PROJECT. Env: -e, VALL_FLAGS_ENV, default prod.`;
const enc = encodeURIComponent;
const state = (e: any) => !e.enabled ? "off" : ["on", e.rollout < 100 ? `${e.rollout}%` : "", e.rules?.length ? `${e.rules.length} rule${e.rules.length > 1 ? "s" : ""}` : ""].filter(Boolean).join(" · ");
const typed = (s: string, type?: string) => {
  if (type === "string") return s;
  if (type === "boolean") return s === "on" || s === "true" ? true : s === "off" || s === "false" ? false : die(`${s}: a boolean flag takes on, off, true or false.`, 2);
  if (type === "number") { const n = Number(s); return s.trim() && Number.isFinite(n) ? n : die(`${s || '""'} is not a number.`, 2); }
  try { return JSON.parse(s); } catch { return type === "json" ? die(`${s} is not valid JSON.`, 2) : s; }
};
const context = (s: string) => { let x: unknown; try { x = JSON.parse(s); } catch {} return x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : die(`--context takes a JSON object, like '{"userId":"u1"}'.`, 2); };

export async function flags(argv: string[]) {
  const p = parse(argv, { multi: ["c"], alias: { p: "project", e: "env", ctx: "c" }, common: "project env",
    cmds: { "projects list get": "", create: "type default description", set: "value rollout rollout-by note", eval: "c context", stale: "days", schedule: "at note" } });
  const [cmd, key, val] = p._;
  if (has(p, "help") || !cmd) return log(HELP);
  const project = str(p, "project") ?? process.env.VALL_FLAGS_PROJECT, envName = str(p, "env") ?? process.env.VALL_FLAGS_ENV ?? "prod";
  const proj = () => enc(project ?? die("Say which project: -p <slug> or VALL_FLAGS_PROJECT.", 2));
  const out = (x: unknown, text: () => void) => (has(p, "json") ? json(x) : text());
  const flagType = async (k: string) => (await api("flags", "GET", `/projects/${proj()}/flags/${enc(k)}`)).type;
  switch (cmd) {
    case "projects": {
      const r = await api("flags", "GET", "/projects");
      return out(r.data, () => r.data.length ? table(r.data.map((x: any) => [x.slug, x.flags, x.environments.map((e: string) => (x.protected.includes(e) ? `${e}*` : e)).join(", ")]), ["PROJECT", "FLAGS", "ENVIRONMENTS"]) : log("No projects: create one in Env."));
    }
    case "list": {
      const r = await api("flags", "GET", `/projects/${proj()}/flags`);
      const envs = r.data[0] ? Object.keys(r.data[0].environments) : [];
      return out(r.data, () => r.data.length ? table(r.data.map((f: any) => [f.key, f.type, ...envs.map((e) => state(f.environments[e]))]), ["FLAG", "TYPE", ...envs.map((e) => e.toUpperCase())]) : log(`No flags in ${project}.`));
    }
    case "get": {
      if (!key) return die("vall flags get <key>", 2);
      const f = await api("flags", "GET", `/projects/${proj()}/flags/${enc(key)}`);
      return out(f, () => log([`${f.key} (${f.type}) default ${JSON.stringify(f.default)}${f.description ? ` · ${f.description}` : ""}`,
        ...Object.entries<any>(f.environments).map(([e, x]) => `  ${e}: ${state(x)}${f.type !== "boolean" ? ` value ${JSON.stringify(x.value)}` : ""}${x.rolloutBy !== "userId" ? ` by ${x.rolloutBy}` : ""}`)].join("\n")));
    }
    case "create": {
      if (!key) return die("vall flags create <key> [--type t] [--default v]", 2);
      const type = str(p, "type") ?? "boolean", def = str(p, "default");
      const f = await api("flags", "POST", `/projects/${proj()}/flags`, { body: { key, type, description: str(p, "description"), default: def === undefined ? undefined : typed(def, type) } });
      return out(f, () => log(`${f.key} created (${f.type}), off in every environment.`));
    }
    case "set": {
      const rollout = whole(p, "rollout"), by = str(p, "rollout-by"), value = str(p, "value"); // an empty --rollout (a variable not set in CI) was 0: off for everybody
      if (!key || (val === undefined && value === undefined && rollout === undefined && by === undefined)) return die("vall flags set <key> on|off|<value> [--rollout N] [-e env]", 2);
      const body: Record<string, unknown> = { note: str(p, "note") };
      if (val === "on" || val === "off") body.enabled = val === "on"; else if (val !== undefined) body.value = typed(val, await flagType(key));
      if (value !== undefined) { if ("value" in body) return die("Give the value once.", 2); body.value = typed(value, await flagType(key)); }
      if (rollout !== undefined) body.rollout = rollout;
      if (by !== undefined) body.rolloutBy = by;
      const r = await api("flags", "PATCH", `/projects/${proj()}/flags/${enc(key)}/envs/${enc(envName)}`, { body });
      return out(r, () => log(`${key} in ${envName}: ${state(r)}${"value" in body ? ` value ${JSON.stringify(r.value)}` : ""}`));
    }
    case "eval": {
      const ctx: Record<string, unknown> = str(p, "context") ? context(str(p, "context")!) : {};
      for (const kv of p.multi.c ?? []) { const [k, v] = kv.split(/=(.*)/s); ctx[k!] = v ?? ""; }
      const r = await api("flags", "POST", `/evaluate/${proj()}/${enc(envName)}`, { body: { context: ctx, ...(key ? { flags: [key] } : {}) } });
      return out(r.flags, () => key ? log(JSON.stringify(r.flags[key].value)) : table(Object.entries<any>(r.flags).map(([k, x]) => [k, JSON.stringify(x.value), x.reason]), ["FLAG", "VALUE", "REASON"]));
    }
    case "stale": {
      const r = await api("flags", "GET", `/projects/${proj()}/stale`, { query: { days: whole(p, "days") ?? 30 } });
      return out(r.data, () => log(r.data.length ? r.data.map((f: any) => `${f.key}: ${f.reason}\n  ${f.hint}`).join("\n") : "Nothing stale."));
    }
    case "schedule": {
      const at = str(p, "at");
      if (!key || val === undefined || !at) return die("vall flags schedule <key> on|off|<value> --at <ISO time> [-e env]", 2);
      const body: Record<string, unknown> = { environment: envName, runAt: at, note: str(p, "note") };
      if (val === "on" || val === "off") body.enabled = val === "on"; else body.value = typed(val, await flagType(key));
      const r = await api("flags", "POST", `/projects/${proj()}/flags/${enc(key)}/schedules`, { body });
      return out(r, () => log(`Scheduled for ${new Date(r.runAt).toISOString()} (${r.id}).`));
    }
    default: return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
  }
}
