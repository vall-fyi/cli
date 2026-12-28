// vall notify: send notifications and read their delivery (notify.vall.fyi /api/v1). Replaces the old gateway's client
// package and its `notify()` (telegram-notif packages/client): scripts and CI run `vall notify send …` with
// VALL_NOTIFY_API_KEY (a Send-only key from Notify → Settings → API keys), or a signed-in `vall login`.
import { parse, has, str, type Parsed } from "../core/args";
import { api, poll } from "../core/http";
import { cut, die, info, json, log, table } from "../core/out";

const HELP = `vall notify <command>

  send <title> [-m message] [-s low|medium|high|critical] [--url u] [--type t] [--tag a]… [--to dest]… [--route r]
       [--template slug] [--var name=value]… [--button "Label=https://…"]… [--silent] [--key idempotency-key] [--wait]
                                       without --to or --route, your routes decide; --wait follows delivery (≤ 30 s;
                                       exit 1: a delivery failed, 3: still waiting)
  get <id>                             one notification and its deliveries
  list [-q text] [--state delivered|waiting|dead|grouped|unrouted] [--severity s] [--source s] [--limit N]
  destinations                         where notifications can go
  templates                            message templates and their variables
  dead                                 dead letters; replay with: vall notify replay <delivery id> | --all

In CI: VALL_NOTIFY_API_KEY=vk_live_… (Notify → Settings → API keys → Send-only key). Global: --json prints raw JSON.`;

/** "name=value" pairs → an object (numbers and true/false stay text; templates render them the same). */
export function pairs(xs: string[], what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const x of xs) {
    const i = x.indexOf("=");
    if (i < 1) die(`${what} takes name=value (got "${x}")`, 2);
    out[x.slice(0, i).trim()] = x.slice(i + 1);
  }
  return out;
}
/** --button "Label=https://…" (the last = splits label from url, so labels may contain =). */
export const buttons = (xs: string[]) => xs.map((x) => {
  const i = x.search(/=https?:\/\//i);
  if (i < 1) return die(`--button takes "Label=https://…" (got "${x}")`, 2);
  return { label: x.slice(0, i).trim(), url: x.slice(i + 1).trim() };
});
/** The POST /notifications body for `send`. */
export function sendBody(p: Parsed) {
  const [, title] = p._;
  const template = str(p, "template");
  if (!title && !template) die("vall notify send <title> (or --template slug)", 2);
  const m = (k: string) => p.multi[k] ?? [];
  const b: Record<string, unknown> = { title, body: str(p, "message"), severity: str(p, "severity"), url: str(p, "url"), type: str(p, "type"),
    tags: m("tag").length ? m("tag") : undefined, destinations: m("to").length ? m("to") : undefined, route: str(p, "route"), template,
    variables: m("var").length ? pairs(m("var"), "--var") : undefined, actions: m("button").length ? buttons(m("button")) : undefined,
    silent: has(p, "silent") || undefined, idempotencyKey: str(p, "key") };
  return Object.fromEntries(Object.entries(b).filter(([, x]) => x !== undefined));
}
const dlv = (n: any) => [n.deliveries?.ok ? `${n.deliveries.ok} delivered` : "", n.deliveries?.waiting ? `${n.deliveries.waiting} waiting` : "",
  n.deliveries?.dead ? `${n.deliveries.dead} dead` : "", n.status === "grouped" ? "grouped" : n.status === "unrouted" ? "no route" : ""].filter(Boolean).join(", ") || "–";

export async function notify(argv: string[]) {
  const p = parse(argv, { bool: ["silent", "wait", "all"], multi: ["tag", "to", "var", "button"], alias: { m: "message", s: "severity", q: "query", t: "type" }, cmds: {
    send: "message severity url type tag to route template var button silent key wait", list: "query state severity source limit", "get destinations templates dead": "", replay: "all" } });
  const [cmd, a1] = p._;
  if (has(p, "help") || !cmd) return log(HELP);
  const out = (x: unknown, text: () => void) => (has(p, "json") ? json(x) : text());
  const show = (n: any) => out(n, () => log([`${n.title}  [${n.severity}]  ${n.id}`, `  ${n.source} · ${n.type} · ${dlv(n)}`,
    ...(n.deliveryLog ?? []).map((d: any) => `  → ${d.destination} (${d.kind}): ${d.state}${d.error ? `, ${d.error}` : ""}`)].join("\n")));
  switch (cmd) {
    case "send": {
      const n = await api("notify", "POST", "/notifications", { body: sendBody(p) });
      if (!has(p, "wait")) return out(n, () => log(`${n.duplicate ? "Duplicate of" : "Sent"} ${n.id}: ${n.status}${n.deliveryIds?.length ? `, ${n.deliveryIds.length} deliveries` : ""}`));
      let g: any = n;
      for (let i = 0; i < 30 && (g.deliveries?.waiting ?? 1) > 0 && g.status !== "unrouted" && g.status !== "grouped"; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        g = await poll("notify", `/notifications/${n.id}`, {}, 20_000);
      }
      show(g);
      if (g.deliveries?.dead) process.exitCode = 1;
      else if ((g.deliveries?.waiting ?? 1) > 0 && g.status !== "unrouted" && g.status !== "grouped") { info(`Not delivered yet after 30 s: vall notify get ${n.id}`); process.exitCode = 3; }
      return;
    }
    case "get": return show(await api("notify", "GET", `/notifications/${encodeURIComponent(a1 ?? die("vall notify get <id>", 2))}`));
    case "list": {
      const r = await api("notify", "GET", "/notifications", { query: { q: str(p, "query"), state: str(p, "state"), severity: str(p, "severity"), source: str(p, "source"), limit: str(p, "limit") ?? 20 } });
      cut(r, "--limit N (up to 200) or narrow it");
      return out(r.data, () => r.data.length ? table(r.data.map((n: any) => [n.id, n.title.length > 50 ? `${n.title.slice(0, 49)}…` : n.title, n.severity, n.source, dlv(n)]), ["ID", "TITLE", "SEVERITY", "SOURCE", "DELIVERY"]) : log("No notifications."));
    }
    case "destinations": {
      const r = await api("notify", "GET", "/destinations");
      return out(r.data, () => table(r.data.map((d: any) => [d.id, d.name, d.kind, d.enabled ? "on" : "off"]), ["ID", "NAME", "KIND", "STATE"]));
    }
    case "templates": {
      const r = await api("notify", "GET", "/templates");
      return out(r.data, () => r.data.length ? table(r.data.map((t: any) => [t.slug, t.name, t.variables.join(", ") || "–", t.enabled ? "on" : "off"]), ["SLUG", "NAME", "VARIABLES", "STATE"]) : log("No templates."));
    }
    case "dead": {
      const r = cut(await api("notify", "GET", "/deliveries", { query: { state: "dead", limit: 50 } }));
      return out(r.data, () => r.data.length ? table(r.data.map((d: any) => [d.id, d.destination, d.error ?? "", d.createdAt]), ["DELIVERY", "DESTINATION", "ERROR", "CREATED"]) : log("No dead letters."));
    }
    case "replay": {
      if (has(p, "all")) { const r = await api("notify", "POST", "/deliveries/replay-dead"); return out(r, () => log(`${r.replayed} replayed`)); }
      const d = await api("notify", "POST", `/deliveries/${encodeURIComponent(a1 ?? die("vall notify replay <delivery id> | --all", 2))}/replay`);
      return out(d, () => log(`Replayed ${d.id}: ${d.state}`));
    }
    default: return die(`vall notify: unknown command "${cmd}" (vall notify --help)`, 2);
  }
}
