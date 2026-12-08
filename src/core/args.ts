// Small argv parser shared by every command: positionals, --flag value, --flag=value, boolean switches, repeatable flags,
// short aliases, and everything after "--" kept apart (for `vall env run -- cmd`).
export type Parsed = { _: string[]; f: Record<string, string | true>; multi: Record<string, string[]>; rest: string[] | null };
export type Spec = { bool?: string[]; multi?: string[]; alias?: Record<string, string> };

export function parse(argv: string[], spec: Spec = {}): Parsed {
  const out: Parsed = { _: [], f: {}, multi: {}, rest: null };
  const bool = new Set(["help", "json", ...(spec.bool ?? [])]), multi = new Set(spec.multi ?? []);
  const alias: Record<string, string> = { h: "help", ...(spec.alias ?? {}) };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { out.rest = argv.slice(i + 1); break; }
    let name: string | undefined, val: string | undefined;
    if (a.startsWith("--") && a.length > 2) [name, val] = a.slice(2).split(/=(.*)/s) as [string, string | undefined];
    else if (/^-[a-zA-Z]$/.test(a)) name = alias[a.slice(1)] ?? a.slice(1);
    else { out._.push(a); continue; }
    name = alias[name] ?? name;
    if (bool.has(name)) { out.f[name] = val === undefined ? true : val; continue; }
    if (val === undefined) {
      if (i + 1 >= argv.length) throw new UsageError(`--${name} needs a value`);
      val = argv[++i]!;
    }
    if (multi.has(name)) (out.multi[name] ??= []).push(val);
    else out.f[name] = val;
  }
  return out;
}
export class UsageError extends Error {}
export const str = (p: Parsed, name: string) => (typeof p.f[name] === "string" ? (p.f[name] as string) : undefined);
export const has = (p: Parsed, name: string) => p.f[name] !== undefined && p.f[name] !== "false";

/** --oidc (before any "--"): CI sign-in for this command (auth.ts oidcToken). */
export function takeOidcFlag(argv: string[]) {
  const end = argv.indexOf("--"), i = argv.findIndex((a, k) => a === "--oidc" && (end < 0 || k < end));
  if (i < 0) return argv;
  process.env.VALL_OIDC = "1";
  return [...argv.slice(0, i), ...argv.slice(i + 1)];
}
