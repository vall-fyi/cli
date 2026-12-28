// vall monitor: uptime checks as code (a checks.yaml in the repo, applied from CI with POST /api/v1/checks/apply) and a list.
import { parse, has, str } from "../core/args";
import { api } from "../core/http";
import { die, json, log, table } from "../core/out";

const HELP = `vall monitor apply -f checks.yaml [--prune] [--dry-run]
                     create or change the file's checks by name (fields left out stay); --prune deletes the org's other checks
vall monitor list    checks with their state
vall monitor test-alert <check id>   a test alert to the check's destinations

checks.yaml: a list of checks, or { checks: [...], prune: true }. Keys as in the API (intervalSec) or snake_case (interval_sec):
  - name: API
    url: https://api.example.com/health
    interval_sec: 60
    alert_destinations: []      # Notify destination ids; none = the org's defaults
  - name: Database
    kind: tcp
    host: db.example.com
    port: 5432
    asset: billing-db`;

const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
/** snake_case keys → the API's camelCase (one level deep; header and extract maps keep their keys). */
export function checksOf(doc: unknown): { checks: Record<string, unknown>[]; prune?: boolean } {
  const top = Array.isArray(doc) ? { checks: doc } : doc && typeof doc === "object" ? doc as Record<string, unknown> : null;
  if (!top || !Array.isArray(top.checks)) throw new Error("The file is a list of checks, or { checks: [...] }.");
  const checks = top.checks.map((c, i) => {
    if (!c || typeof c !== "object" || Array.isArray(c) || typeof (c as any).name !== "string") throw new Error(`checks[${i}] needs a name.`);
    return Object.fromEntries(Object.entries(c as Record<string, unknown>).map(([k, v]) => [camel(k), v]));
  });
  return { checks, ...(typeof top.prune === "boolean" ? { prune: top.prune } : {}) };
}

export async function monitor(argv: string[]) {
  const p = parse(argv, { bool: ["prune", "dry-run"], alias: { f: "file" }, cmds: { apply: "file prune dry-run", "list test-alert": "" } });
  const [cmd, arg] = p._;
  if (has(p, "help") || !cmd) return log(HELP);
  if (cmd === "list") {
    const r = await api("monitor", "GET", "/checks");
    if (has(p, "json")) return json(r.data);
    return table(r.data.map((c: any) => [c.id, c.state, c.name, c.target]), ["ID", "STATE", "NAME", "TARGET"]);
  }
  if (cmd === "test-alert") {
    if (!arg) return die("vall monitor test-alert <check id>", 2);
    const r = await api("monitor", "POST", `/checks/${encodeURIComponent(arg)}/test-alert`);
    if (has(p, "json")) return json(r);
    return log(`Test alert sent to ${r.destinations} destination${r.destinations === 1 ? "" : "s"}.`);
  }
  if (cmd !== "apply") return die(`Unknown: vall monitor ${cmd}.\n\n${HELP}`, 2);
  const file = str(p, "file") ?? arg;
  if (!file) return die("vall monitor apply -f checks.yaml", 2);
  const f = Bun.file(file);
  if (!(await f.exists())) return die(`No file ${file}.`);
  const text = await f.text();
  let body;
  try { body = checksOf(/\.json$/i.test(file) ? JSON.parse(text) : Bun.YAML.parse(text)); } catch (e) { return die(`${file}: ${(e as Error).message}`); }
  const r = await api("monitor", "POST", "/checks/apply", { body: { ...body, ...(has(p, "prune") ? { prune: true } : {}), ...(has(p, "dry-run") ? { dryRun: true } : {}) } });
  if (has(p, "json")) return json(r);
  const n = (k: string) => (r[k] as string[]).length;
  log(`${r.dryRun ? "Would apply" : "Applied"}: ${n("created")} created, ${n("updated")} changed, ${n("unchanged")} unchanged, ${n("deleted")} deleted.`);
}
