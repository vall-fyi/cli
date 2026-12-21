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
/** A flag that the API takes as an integer: digits only (a typo like 10x or 1.5 is a usage error, never NaN → null). */
export const whole = (p: Parsed, name: string) => {
  const s = str(p, name);
  if (s === undefined) return undefined;
  if (!/^\d{1,15}$/.test(s)) throw new UsageError(`--${name} takes a whole number.`);
  return Number(s);
};

/** --org <handle> / --org=<handle> (before any "--", so `vall env run -- cmd --org x` keeps the child's flag): sets VALL_ORG for
 *  this command. Returns the argv without it, or null when the handle is missing. */
export function takeOrgFlag(argv: string[]): string[] | null {
  const end = argv.indexOf("--"), i = argv.findIndex((a, k) => (a === "--org" || a.startsWith("--org=")) && (end < 0 || k < end));
  if (i < 0) return argv;
  const eq = argv[i]!.startsWith("--org="), v = eq ? argv[i]!.slice(6) : argv[i + 1];
  if (!v || (!eq && (v === "--" || v.startsWith("-")))) return null;
  process.env.VALL_ORG = v;
  return [...argv.slice(0, i), ...argv.slice(i + (eq ? 1 : 2))];
}
/** An error nobody turned into a CliError (a file that isn't there, bad JSON in a file): one line on stderr, exit 1. The stack
 *  only with VALL_DEBUG=1. */
export function crashed(prog: string, e: unknown) {
  if (process.env.VALL_DEBUG === "1") process.stderr.write(`${(e as Error)?.stack ?? e}\n`);
  process.stderr.write(`${prog}: ${(e as Error)?.message ?? String(e)}\n`);
  return 1;
}

/** --oidc (before any "--"): CI sign-in for this command (auth.ts oidcToken). */
export function takeOidcFlag(argv: string[]) {
  const end = argv.indexOf("--"), i = argv.findIndex((a, k) => a === "--oidc" && (end < 0 || k < end));
  if (i < 0) return argv;
  process.env.VALL_OIDC = "1";
  return [...argv.slice(0, i), ...argv.slice(i + 1)];
}
