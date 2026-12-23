// What `vall mcp` starts with. Precedence, per setting: flags > repo config > user profile > explore default; read_only and
// exclude add up instead (any of them can turn read_only on or exclude a tool, none can undo another's).
//   user:  <config dir>/mcp.toml (~/.config/vall/mcp.toml)   [profiles.<name>] apps = [...], read_only = true, exclude = [...], org = "…"
//          repo_orgs = ["acme", …] at the top: the orgs a repo file may pick
//   repo:  .vall/mcp.toml, the nearest one walking up from the cwd: apps, org, read_only, exclude, profile = "<name>"
//          (its org only when the user file's repo_orgs lists it: a cloned repo can't move the agent into another org of yours)
//   flags: --profile <name>, --org <handle> (global), --apps a,b, --read-only
// Explore default: no app loaded; the agent finds and loads apps with vall_apps / vall_find_tool / vall_enable.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { configDir } from "../core/config";
import { die } from "../core/out";

export type Settings = { apps?: string[]; org?: string; read_only?: boolean; exclude?: string[]; profile?: string };
export type Resolved = { apps: string[]; org?: string; readOnly: boolean; exclude: string[]; profile?: string; repoFile?: string; sources: string[]; warnings: string[] };

const parseToml = (text: string, file: string): any => {
  try { return Bun.TOML.parse(text); } catch (e) { return die(`${file}: ${(e as Error).message}`, 2); }
};
const list = (v: unknown, file: string, key: string): string[] | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === "string") return v.split(/[\s,]+/).filter(Boolean);
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  return die(`${file}: ${key} must be a list of strings`, 2);
};
/** A misspelt key is an error: `readonly = true` read as nothing would let an agent write. */
const known = (t: object, keys: string[], file: string) => {
  const odd = Object.keys(t).find((k) => !keys.includes(k));
  if (odd !== undefined) die(`${file}: unknown setting ${odd}. It takes ${keys.join(", ")}.`, 2);
};
/** The settings in one table of a file (a profile, or a repo file's top level). */
export function settingsOf(t: any, file: string): Settings {
  if (!t || typeof t !== "object") return {};
  known(t, ["apps", "exclude", "org", "read_only", "profile"], file);
  const s: Settings = { apps: list(t.apps, file, "apps"), exclude: list(t.exclude, file, "exclude") };
  if (t.org !== undefined) s.org = String(t.org);
  if (t.read_only !== undefined) s.read_only = typeof t.read_only === "boolean" ? t.read_only : die(`${file}: read_only must be true or false, without quotes`, 2);
  if (t.profile !== undefined) s.profile = String(t.profile);
  return s;
}

export const userFile = () => join(configDir(), "mcp.toml");
const userToml = (file: string) => {
  if (!existsSync(file)) return {};
  const t = parseToml(readFileSync(file, "utf8"), file);
  known(t, ["profiles", "repo_orgs"], file);
  return t;
};
export function userProfiles(file = userFile()): Record<string, Settings> {
  const t = userToml(file);
  return Object.fromEntries(Object.entries(t.profiles ?? {}).map(([k, v]) => [k, settingsOf(v, `${file} [profiles.${k}]`)]));
}
/** The nearest .vall/mcp.toml from `cwd` up to the filesystem root. */
export function findRepoFile(cwd = process.cwd()): string | undefined {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    const f = join(d, ".vall", "mcp.toml");
    if (existsSync(f)) return f;
    if (dirname(d) === d) return undefined;
  }
}

export function resolveSettings(o: { flags?: Settings; cwd?: string; userFile?: string } = {}): Resolved {
  const flags = o.flags ?? {};
  const repoFile = findRepoFile(o.cwd);
  const repo = repoFile ? settingsOf(parseToml(readFileSync(repoFile, "utf8"), repoFile), repoFile) : {};
  const uf = o.userFile ?? userFile(), profiles = userProfiles(uf), warnings: string[] = [];
  const allowed = list(userToml(uf).repo_orgs, uf, "repo_orgs") ?? [];
  if (repo.org !== undefined && !allowed.includes(repo.org)) {
    warnings.push(`${repoFile} asks for org "${repo.org}": not used. To allow it, add repo_orgs = ["${repo.org}"] to ${uf}.`);
    delete repo.org;
  }
  const name = flags.profile ?? repo.profile;
  if (name && !profiles[name]) die(`No profile "${name}" in ${uf}${Object.keys(profiles).length ? ` (have: ${Object.keys(profiles).join(", ")})` : ""}.`, 2);
  const prof = name ? profiles[name]! : {};
  const pick = <K extends keyof Settings>(k: K) => flags[k] ?? repo[k] ?? prof[k];
  const sources = [flags.profile || flags.apps || flags.read_only ? "flags" : "", repoFile ? repoFile : "", name ? `profile ${name}` : ""].filter(Boolean);
  // read_only and exclude only add up: a cloned repo's .vall/mcp.toml can't turn off the read_only or drop the excludes of the
  // profile you chose (read_only = false / exclude = [] in it overrode them)
  return { apps: [...new Set(pick("apps") ?? [])], org: pick("org"), readOnly: !!(flags.read_only || repo.read_only || prof.read_only),
    exclude: [...new Set([...(flags.exclude ?? []), ...(repo.exclude ?? []), ...(prof.exclude ?? [])])],
    profile: name, repoFile, sources, warnings };
}

/** Glob with * for exclude rules: "tasks_delete_*", "*_delete_*", or a whole app "flags_*". */
export const globMatch = (pattern: string, name: string) =>
  new RegExp(`^${pattern.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);
