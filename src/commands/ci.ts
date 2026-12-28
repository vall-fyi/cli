// vall ci: the org's CI access rules (accounts → Org → CI access, vall.fyi platform/oidc.md) with a `vall login` session.
// Owners and admins only. In CI itself, sign in with `vall login --oidc` (core/auth.ts oidcToken).
import { existsSync, readFileSync } from "node:fs";
import { parse, has, str, whole } from "../core/args";
import { accountsJson, orgWanted, session } from "../core/auth";
import { die, info, json, log, table } from "../core/out";
import { readText } from "../core/sys";

const HELP = `vall ci <command>   CI access rules (owners and admins; sign in with vall login)

  rules                              the org's rules
  add --name N --provider github|gitlab|bitbucket|custom --match claim=pattern … --scope s …
      [--issuer URL] [--audience A] [--ttl MIN] [--expires YYYY-MM-DD] [--allow-pr] [--jwks FILE]
                                     e.g. --match repository=acme/shop --match ref=refs/heads/main --scope env:secrets:read --scope env:project:shop
  on|off|repin|rm <id>               turn a rule on/off, forget its pinned ids, delete it
  test <claims.json|token|->         which rules a token (or its claims) matches

In CI: vall login --oidc --org <handle>, or --oidc --org <handle> on one command. Docs: https://vall.fyi/docs/platform/ci-access/`;

async function call(method: string, path: string, body?: unknown) {
  const s = session();
  if (!s) return die("Not signed in. Run `vall login`.", 4);
  const org = orgWanted();
  const { r, j } = await accountsJson(`/api/cli/ci${path}${org ? `${path.includes("?") ? "&" : "?"}org=${encodeURIComponent(org)}` : ""}`, {
    method, headers: { authorization: `Bearer ${s}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) return die(j.error?.message ?? j.message ?? `accounts: HTTP ${r.status}`, r.status === 401 || r.status === 403 ? 4 : 1);
  return j;
}

export async function ci(argv: string[]) {
  const p = parse(argv, { bool: ["allow-pr"], multi: ["match", "scope"], cmds: { "rules ls on off repin rm delete test": "", add: "name provider match scope issuer audience ttl expires allow-pr jwks" } });
  const [cmd, arg] = p._;
  if (has(p, "help") || !cmd) return log(HELP);
  switch (cmd) {
    case "rules": case "ls": {
      const j = await call("GET", "/rules");
      if (has(p, "json")) return json(j.data);
      if (!j.data.length) return info("No rules.");
      return table(j.data.map((r: any) => [r.id, r.name + (r.disabled ? " (off)" : ""), r.provider, Object.entries(r.conditions).map(([k, v]) => `${k}=${v}`).join(" "), r.scopes.join(" "), `${Math.round(r.ttl / 60)}m`]),
        ["ID", "NAME", "PROVIDER", "MATCH", "GRANTS", "TTL"]);
    }
    case "add": {
      const conditions = Object.fromEntries((p.multi.match ?? []).map((m) => { const i = m.indexOf("="); if (i < 1) die(`--match ${m}: use claim=pattern`, 2); return [m.slice(0, i), m.slice(i + 1)]; }));
      const jf = str(p, "jwks"), ttl = whole(p, "ttl"); // "10m" was no time at all: the rule got the default
      const body = { name: str(p, "name"), provider: str(p, "provider") ?? "github", issuer: str(p, "issuer"), audience: str(p, "audience"), conditions, scopes: p.multi.scope ?? [],
        ttl: ttl === undefined ? undefined : ttl * 60, expiresAt: str(p, "expires"), allowPr: has(p, "allow-pr"),
        jwks: jf ? (existsSync(jf) ? readFileSync(jf, "utf8") : die(`No such file: ${jf}`, 2)) : undefined };
      const r = await call("POST", "/rules", body);
      return has(p, "json") ? json(r) : info(`Added rule ${r.name} (${r.id}).`);
    }
    case "on": case "off": case "repin": {
      if (!arg) return die(`vall ci ${cmd} <id>`, 2);
      const r = await call("POST", `/rules/${encodeURIComponent(arg)}/${cmd}`);
      return has(p, "json") ? json(r ?? { id: arg, ok: true }) : info("Saved.");
    }
    case "rm": case "delete": {
      if (!arg) return die("vall ci rm <id>", 2);
      await call("DELETE", `/rules/${encodeURIComponent(arg)}`);
      return has(p, "json") ? json({ id: arg, deleted: true }) : info("Deleted.");
    }
    case "test": {
      const raw = !arg || arg === "-" ? await readText("-") : existsSync(arg) ? readFileSync(arg, "utf8") : arg;
      const t = raw.trim();
      const j = await call("POST", "/test", /^[\w-]+\.[\w-]+\.[\w-]*$/.test(t) ? { token: t } : { claims: (() => { try { return JSON.parse(t); } catch { return die("Pass a token or claims JSON.", 2); } })() });
      if (has(p, "json")) return json(j.results);
      return table(j.results.map((r: any) => [r.name, r.match ? "match" : `no: ${r.reason}`]), ["RULE", "RESULT"]);
    }
  }
  return die(`vall ci: unknown command "${cmd}" (vall ci --help)`, 2);
}
