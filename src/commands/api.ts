// vall api <app>                                list the app's operations (from its /openapi.json)
// vall api <app> <METHOD> <path> [-d json|@file|-] [-q k=v …] [-H k:v …] [-o file] [--raw]
// Works for every app: the path is relative to /api/v1 unless it starts with /api/.
import { parse, has, str } from "../core/args";
import { appUrl, errorText, request } from "../core/http";
import { die, json, log, table } from "../core/out";

const HELP = `vall api <app>                         the app's API operations (from <app>.vall.fyi/openapi.json)
vall api <app> <METHOD> <path> [options]  call one

  -d, --data <json|@file|->    request body (JSON; @file reads a file, - reads stdin)
  -X, --method <METHOD>        the method, with the path given first (vall api tasks -X DELETE /tasks/WEB-1)
  -q, --query k=v              query parameter (repeatable)
  -H, --header 'k: v'          extra header (repeatable)
  -o, --output <file>          save the response body to a file (- for stdout, nothing else printed)
  --raw                        print the body as it came (no JSON pretty-printing)
  -i, --include                print the status line and headers first

Examples:
  vall api tasks GET /tasks -q project=NTS -q status=Review
  vall api tasks POST /tasks -d '{"project":"NTS","title":"Ship the CLI"}'
  vall api hooks GET /endpoints`;

export async function apiCmd(argv: string[]) {
  const p = parse(argv, { bool: ["raw", "include"], multi: ["query", "header"], alias: { d: "data", q: "query", H: "header", o: "output", X: "method", i: "include" } });
  const [app, m1, p1] = p._;
  if (has(p, "help") || !app) return log(HELP);
  if (!/^[a-z][a-z0-9-]*$/.test(app)) return die(`"${app}" isn't an app id (vall apps lists them).`, 2);
  if (!m1) return listOps(app, has(p, "json"));
  let method = (str(p, "method") ?? m1).toUpperCase(), path = p1;
  // `vall api tasks /tasks` (GET, or POST with -d); -X/--method still wins: `vall api tasks -X DELETE /tasks/1`
  if (!path && m1.startsWith("/")) { path = m1; method = (str(p, "method") ?? (str(p, "data") !== undefined ? "POST" : "GET")).toUpperCase(); }
  if (!path || !/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(method)) return die(`vall api ${app} <GET|POST|PUT|PATCH|DELETE> <path>`, 2);
  const query: Record<string, string> = {};
  for (const kv of p.multi.query ?? []) { const [k, v] = kv.split(/=(.*)/s); query[k!] = v ?? ""; }
  const headers: Record<string, string> = {};
  for (const h of p.multi.header ?? []) { const [k, v] = h.split(/:(.*)/s); if (k && v !== undefined) headers[k.trim().toLowerCase()] = v.trim(); }
  let body: string | undefined;
  const d = str(p, "data");
  if (d !== undefined) {
    body = d === "-" ? await Bun.stdin.text() : d.startsWith("@") ? await Bun.file(d.slice(1)).text() : d;
    headers["content-type"] ??= "application/json";
  }
  const res = await request(app, method, path, { query, headers, raw: body });
  if (has(p, "include")) { log(`HTTP ${res.status} ${res.statusText}`); for (const [k, v] of res.headers) log(`${k}: ${v}`); log(); }
  const out = str(p, "output");
  if (out) {
    if (!res.ok) return die(await errorText(app, res), res.status === 401 || res.status === 403 ? 4 : 1);
    if (out === "-") return void await Bun.write(Bun.stdout, res); // -o -: the body to stdout, nothing else (pipes)
    await Bun.write(out, res);
    return log(`${out} (${res.headers.get("content-type") ?? "?"})`);
  }
  const text = await res.text();
  const pretty = () => { try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; } };
  if (text) process.stdout.write((has(p, "raw") ? text : pretty()).replace(/\n?$/, "\n"));
  if (!res.ok) process.exitCode = res.status === 401 || res.status === 403 ? 4 : 1;
}

async function listOps(app: string, asJson: boolean) {
  const r = await fetch(`${appUrl(app)}/openapi.json`).catch(() => null);
  if (!r?.ok) return die(`${app}: no API description at ${appUrl(app)}/openapi.json`);
  const doc = await r.json() as any;
  const ops: { method: string; path: string; summary: string }[] = [];
  for (const [path, item] of Object.entries<any>(doc.paths ?? {}))
    for (const [m, op] of Object.entries<any>(item)) if (/^(get|post|put|patch|delete)$/.test(m)) ops.push({ method: m.toUpperCase(), path: path.replace(/^\/api\/v1/, ""), summary: op.summary ?? "" });
  if (asJson) return json(ops);
  log(`${doc.info?.title ?? app} — ${appUrl(app)}/api/v1 (paths below are relative to it)\n`);
  table(ops.map((o) => [o.method, o.path, o.summary]));
}
