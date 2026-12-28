// vall login | logout | whoami | org list | org use <org> | apps
import { parse, has, str } from "../core/args";
import * as A from "../core/auth";
import { join } from "node:path";
import { configDir, readConfig, writeConfig, writeJson } from "../core/config";
import { die, info, json, log, table } from "../core/out";

export async function login(argv: string[]) {
  const p = parse(argv, { bool: ["no-browser", "oidc"], cmds: { "": "no-browser oidc org rule apps" } });
  if (has(p, "help")) return log("vall login [--org <handle>] [--no-browser]\n\nSigns in through your browser (a one-time code you approve at accounts.vall.fyi/device).\nThe session is kept in your OS keychain when there is one, else in a 0600 file in ~/.config/vall.\n\nvall login --oidc [--org <handle>] [--rule <name>] [--apps env,docs]\n\nCI: exchanges the pipeline's identity token (GitHub Actions with id-token: write, GitLab id_tokens VALL_ID_TOKEN,\nBitbucket oidc: true, or VALL_OIDC_TOKEN) for a short-lived token; every vall command and vall mcp then use it.\nRules: accounts.vall.fyi → your org → CI access. Docs: https://vall.fyi/docs/platform/ci-access/");
  if (has(p, "oidc")) {
    const t = await A.oidcLogin({ org: str(p, "org"), rule: str(p, "rule"), apps: str(p, "apps") });
    const out = { via: "oidc", org: t.org, rule: t.rule, scope: t.scope, expiresAt: new Date(t.exp * 1000).toISOString() };
    return has(p, "json") ? json(out) : info(`Signed in for CI: ${t.org.name} (${t.org.handle}) · rule ${t.rule?.name ?? "?"} · until ${out.expiresAt.slice(11, 16)} UTC.`);
  }
  if (A.envKey()) info("Note: VALL_API_KEY is set; commands keep using it until you unset it.");
  const r = await A.login({ browser: !has(p, "no-browser"), org: str(p, "org"), print: info });
  if (has(p, "json")) return json({ via: "session", user: r.user, org: readConfig().org ?? r.org.handle, store: r.store });
  info(`Signed in as ${r.user.email}. Org: ${readConfig().org ?? r.org.handle}${r.store === "file" ? ` (session saved in ${join(configDir(), "credentials.json")}, no keychain here)` : ""}.`);
}
export async function logout(argv: string[] = []) {
  const p = parse(argv, { cmds: { "": "" } });
  if (has(p, "help")) return log("vall logout\n\nSigns out on this machine."); // before, asking for help signed out
  const was = await A.logout();
  if (has(p, "json")) return json({ signedOut: was });
  info(was ? "Signed out." : "Wasn't signed in.");
}
export async function whoami(argv: string[]) {
  const p = parse(argv, { cmds: { "": "" } });
  if (A.oidcMode()) {
    const t = await A.oidcToken();
    const out = { via: "oidc", org: t.org, rule: t.rule, scope: t.scope, expiresAt: new Date(t.exp * 1000).toISOString() };
    return has(p, "json") ? json(out) : log(`CI (OIDC) · rule ${t.rule?.name ?? "?"}\norg:     ${t.org.name} (${t.org.handle})\nscopes:  ${t.scope ?? ""}\nuntil:   ${out.expiresAt}`);
  }
  if (A.envKey()) {
    const out = { via: "api_key", source: process.env.VALL_API_KEY ? "VALL_API_KEY" : "VALL_<APP>_API_KEY", note: "API keys carry one org and one app; the app checks it on each call." };
    return has(p, "json") ? json(out) : log(`Using an API key from ${out.source}.\n${out.note}`);
  }
  const m = await A.me();
  if (!m) return die("Not signed in. Run `vall login`.", 4);
  const t = await A.accessToken();
  if (has(p, "json")) return json({ via: "session", user: m.user, org: t.org, session: m.session.name });
  log(`${m.user.name} <${m.user.email}>\norg:     ${t.org.name} (${t.org.handle}) · ${t.org.role ?? ""}\nsession: ${m.session.name}`);
}
export async function org(argv: string[]) {
  const p = parse(argv, { cmds: { "": "" } });
  const [sub, target] = p._;
  if (has(p, "help") || !sub || !["list", "ls", "use", "current"].includes(sub))
    return log("vall org list            your organizations\nvall org use <handle>    use this org for the next commands\nvall org current         the org commands run in\n\nOne command only: --org <handle> or VALL_ORG=<handle>.");
  if (A.envKey()) return die("VALL_API_KEY is set: an API key always acts in its own org.", 2);
  if (sub === "current") { const t = await A.accessToken(); return has(p, "json") ? json(t.org) : log(`${t.org.name} (${t.org.handle})`); }
  const m = await A.me();
  if (!m) return die("Not signed in. Run `vall login`.", 4);
  if (sub === "use") {
    if (!target) return die("vall org use <handle>", 2);
    const o = m.orgs.find((x) => x.handle === target.toLowerCase() || x.id === target || x.name.toLowerCase() === target.toLowerCase());
    if (!o) return die(`You're not in "${target}". Yours: ${m.orgs.map((x) => x.handle).join(", ")}`);
    writeConfig({ org: o.handle });
    writeJson("tokens.json", {});
    if (has(p, "json")) return json({ id: o.id, handle: o.handle, name: o.name, overriddenBy: process.env.VALL_ORG && process.env.VALL_ORG !== o.handle ? process.env.VALL_ORG : null });
    info(`Now using ${o.name} (${o.handle}).`);
    // VALL_ORG (or --org) beats the saved default: say so instead of claiming the switch took effect here
    if (process.env.VALL_ORG && process.env.VALL_ORG !== o.handle) info(`VALL_ORG=${process.env.VALL_ORG} is set, so commands in this shell still use ${process.env.VALL_ORG}.`);
    return;
  }
  const cur = A.orgWanted();
  if (has(p, "json")) return json(m.orgs);
  table(m.orgs.map((o) => [o.handle === cur || (!cur && o.id === m.session.defaultOrg) ? "*" : " ", o.handle, o.name, o.kind, o.role]), [" ", "HANDLE", "NAME", "KIND", "ROLE"]);
}
export async function apps(argv: string[]) {
  const p = parse(argv, { cmds: { "": "" } });
  const r = await fetch("https://ui.vall.fyi/registry.json").then((x) => x.json() as any).catch(() => null);
  if (!r) return die("Can't reach ui.vall.fyi/registry.json.");
  const list = (r.apps as any[]).map((a) => ({ id: a.id, name: a.name, url: a.url, tagline: a.tagline ?? a.summary ?? "" }));
  if (has(p, "json")) return json(list);
  table(list.map((a) => [a.id, a.name, a.tagline]), ["APP", "NAME", ""]);
  log("\nEvery app: vall api <app> (its operations), vall api <app> GET /path. Built-in commands: vall help.");
}
