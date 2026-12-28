// vall api <app>                                list the app's operations (from its /openapi.json)
// vall api <app> <METHOD> <path> [-d json|@file|-] [-q k=v …] [-H k:v …] [-o file] [--raw]
// Works for every app: the path is relative to /api/v1 unless it starts with /api/ or is a whole address of the app.
// Bytes in, bytes out: a body from a file or stdin is sent as it is, and an answer that isn't JSON is printed as it came.
import { createReadStream, statSync } from "node:fs";
import { parse, has, str } from "../core/args";
import { apiPath, appUrl, errorText, request } from "../core/http";
import { die, info, isTTY, json, log, save, table } from "../core/out";

const HELP = `vall api <app>                         the app's API operations (from <app>.vall.fyi/openapi.json)
vall api <app> <METHOD> <path> [options]  call one

  -d, --data <json|@file|->    request body: JSON, @file sends a file as it is, - sends stdin. The type comes from the
                               file's name; without one: JSON if it is JSON, else plain bytes (-H 'content-type: …' wins)
  -X, --method <METHOD>        the method, with the path given first (vall api tasks -X DELETE /tasks/WEB-1)
  -q, --query k=v              query parameter (repeatable)
  -H, --header 'k: v'          extra header (repeatable)
  -o, --output <file>          save the response body to a file (- for stdout, nothing else printed)
  --raw                        print the body byte for byte (JSON is laid out otherwise)
  -i, --include                print the status line and headers first

Examples:
  vall api tasks GET /tasks -q project=NTS -q status=Review
  vall api tasks POST /tasks -d '{"project":"NTS","title":"Ship the CLI"}'
  vall api files PUT https://files.vall.fyi/photo.png -d @photo.png
  vall api hooks GET /endpoints

Paths are relative to /api/v1. The few routes beside it are listed with their whole address; call them with it.`;

/** How an operation is listed: whatever leads back to it when it is called that way. */
export const shown = (app: string, path: string) => [path.replace(/^\/api\/v1(?=\/)/, ""), path].find((p) => apiPath(p) === path) ?? appUrl(app) + path;
const isJson = (b: Uint8Array) => { try { const x = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(b)); return typeof x === "object" && x !== null; } catch { return false; } };
/** The body -d names, and its type. A file on disk is sent from there (and again after a fresh sign-in), never held as text. */
async function bodyOf(d: string): Promise<{ raw: BodyInit; type: string }> {
  if (d !== "-" && !d.startsWith("@")) return { raw: d, type: "application/json" };
  const name = d === "-" || d === "@-" ? "" : d.slice(1), st = name ? statSync(name, { throwIfNoEntry: false }) : null;
  if (name && !st) return die(`${name}: no such file`);
  if (st?.isDirectory()) return die(`${name} is a folder`);
  const file = st?.isFile() ? Bun.file(name) : null;
  const known = /\.[a-z0-9]+$/i.test(name) ? Bun.file(name).type.replace(/;.*/, "") : "";
  if (file && known && known !== "application/octet-stream") return { raw: file, type: known };
  if (file && file.size > 16 << 20) return { raw: file, type: "application/octet-stream" };
  const bytes = file ? await file.bytes() : new Uint8Array(Buffer.concat(await Array.fromAsync(name ? createReadStream(name) : process.stdin) as Buffer[]));
  return { raw: bytes, type: isJson(bytes) ? "application/json" : "application/octet-stream" };
}

export async function apiCmd(argv: string[]) {
  const p = parse(argv, { bool: ["raw", "include"], multi: ["query", "header"], alias: { d: "data", q: "query", H: "header", o: "output", X: "method", i: "include" }, cmds: { "": "raw include query header data output method" } });
  const [app, m1, p1] = p._;
  if (has(p, "help") || !app) return log(HELP);
  if (!/^[a-z][a-z0-9-]*$/.test(app)) return die(`"${app}" isn't an app id (vall apps lists them).`, 2);
  if (!m1) return listOps(app, has(p, "json"));
  let method = (str(p, "method") ?? m1).toUpperCase(), path = p1;
  // `vall api tasks /tasks` (GET, or POST with -d); -X/--method still wins: `vall api tasks -X DELETE /tasks/1`
  if (!path && m1.startsWith("/")) { path = m1; method = (str(p, "method") ?? (str(p, "data") !== undefined ? "POST" : "GET")).toUpperCase(); }
  if (!path || !/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(method)) return die(`vall api ${app} <GET|POST|PUT|PATCH|DELETE> <path>`, 2);
  const query: Record<string, string[]> = {}; // the same name twice: both are sent
  for (const kv of p.multi.query ?? []) { const [k, v] = kv.split(/=(.*)/s); (query[k!] ??= []).push(v ?? ""); }
  const headers: Record<string, string> = {};
  for (const h of p.multi.header ?? []) { const [k, v] = h.split(/:(.*)/s); if (k && v !== undefined) headers[k.trim().toLowerCase()] = v.trim(); }
  let body: BodyInit | undefined;
  const d = str(p, "data");
  if (d !== undefined) { const b = await bodyOf(d); body = b.raw; headers["content-type"] ??= b.type; }
  const res = await toFile(await request(app, method, path, { query, headers, raw: body }), app, method, has(p, "include"));
  if (has(p, "include")) { log(`HTTP ${res.status} ${res.statusText}`); for (const [k, v] of res.headers) log(`${k}: ${v}`); log(); }
  const out = str(p, "output");
  if (out) {
    if (!res.ok) return die(await errorText(app, res), res.status === 401 || res.status === 403 ? 4 : 1);
    await save(res, out);
    if (out === "-") return; // the body, nothing else (pipes)
    return log(`${out} (${res.headers.get("content-type") ?? "?"})`);
  }
  const type = res.headers.get("content-type") ?? "";
  if (!has(p, "raw") && (!type || /[/+]json\b|^text\/(plain|html)/.test(type))) {
    const bytes = await res.bytes(); let nice: string | undefined;
    try { nice = JSON.stringify(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), null, 2) + "\n"; } catch { /* not JSON: as it came */ }
    if (bytes.length) process.stdout.write(nice ?? bytes);
    if (!nice && bytes.length && isTTY() && bytes.at(-1) !== 10) log();
  } else if (isTTY() && !/^text\/|[/+](json|xml|javascript|yaml)\b/.test(type)) info(`${type || "A file"}, not shown here. Save it with -o <file>.`);
  else await save(res, "-");
  if (res.status >= 300 && res.status < 400) info(`HTTP ${res.status}: ${res.headers.get("location") ?? "no address"}`);
  if (!res.ok) process.exitCode = res.status === 401 || res.status === 403 ? 4 : 1;
}

/** A route that answers with the address of the file (a signed link that is good for minutes): go there, without the sign-in. */
async function toFile(res: Response, app: string, method: string, include: boolean): Promise<Response> {
  const to = res.headers.get("location");
  if (include || !to || !/^30[12378]$/.test(String(res.status)) || method !== "GET") return res;
  const url = URL.canParse(to, appUrl(app)) ? new URL(to, appUrl(app)) : null;
  if (!url || url.origin === new URL(appUrl(app)).origin || !/^https?:$/.test(url.protocol) || url.origin === new URL(appUrl("accounts")).origin) return res; // a page to sign in on isn't the file
  await res.body?.cancel();
  return fetch(url).catch((e) => die(`Can't reach ${url.origin}: ${(e as Error).message}`));
}

async function listOps(app: string, asJson: boolean) {
  const r = await fetch(`${appUrl(app)}/openapi.json`).catch(() => null);
  if (!r?.ok) return die(`${app}: no API description at ${appUrl(app)}/openapi.json`);
  const doc = await r.json() as any;
  const ops: { method: string; path: string; summary: string }[] = [];
  for (const [path, item] of Object.entries<any>(doc.paths ?? {}))
    for (const [m, op] of Object.entries<any>(item)) if (/^(get|post|put|patch|delete)$/.test(m)) ops.push({ method: m.toUpperCase(), path: shown(app, path), summary: op.summary ?? "" });
  if (asJson) return json(ops);
  log(`${doc.info?.title ?? app} — ${appUrl(app)}/api/v1 (paths below are relative to it, unless they are whole addresses)\n`);
  table(ops.map((o) => [o.method, o.path, o.summary]));
}
