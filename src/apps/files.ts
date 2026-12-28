// vall files: upload (any size: big files go up in parts and resume after a dropped connection), list, download, share links,
// upload requests. Through Files' documented API (files.vall.fyi/openapi.json).
import { resolve, basename } from "node:path";
import { existsSync, statSync } from "node:fs";
import { parse, has, str, whole } from "../core/args";
import { all, api, errorText, request } from "../core/http";
import { readJson, writeJson } from "../core/config";
import { die, info, isTTY, json, log, save as saveTo, table } from "../core/out";

const HELP = `vall files upload <file>… [--expires 7d] [--max N] [--folder id] [--name n] [--link]
                                         big files go up in parts; run it again to resume. --link: one link for all of them
vall files ls [-q text] [--bin] [--folder id|root] [--all]
                                         your files in Files, newest first (100; --all: every page);
                                         --folder: only that folder's own files (root: top level)
vall files get <id> [-o file|-]          download (doesn't count toward its limits); -o - writes it to stdout;
                                         without -o an existing file is never replaced
vall files rm <id> [--forever]           to the bin (or delete for good)
vall files share <id>… [--expires 7d] [--max N] [--password p] [--to a@x.com,b@y.com] [--name n]
                                         a link; --to: only these people (they get it by email, open it with a code)
vall files request <name> [--expires 7d] [--max-files 20] [--message text] [--password p]
                                         a link anyone can send files to (lands in a new folder)
vall files requests                      your upload requests`;

/** One request carries files up to this size; bigger ones go in parts (Cloudflare refuses bodies over 100 MB). */
export const SMALL = 90 * 1024 ** 2;
/** Parts through Files itself (when storage has no direct upload): each under 100 MB. */
export const CHUNK = 90 * 1024 ** 2;
const KEEP_MS = 22 * 3600e3; // storage drops an unfinished direct upload a day after it starts
const STATE = "files-uploads.json";
type Saved = { mode: "direct" | "chunked"; id: string; partSize?: number; done: number[]; created: number };

const retryMs = () => Number(process.env.VALL_FILES_RETRY_MS ?? 1000);
const fmt = (n: number) => { const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return `${i ? n.toFixed(1) : n} ${u[i]}`; };
/** Part numbers 1…n for a size, and which are still missing. */
export const partsOf = (size: number, partSize: number) => Array.from({ length: Math.max(1, Math.ceil(size / partSize)) }, (_, i) => i + 1);
export const missing = (size: number, partSize: number, done: number[]) => partsOf(size, partSize).filter((n) => !done.includes(n));

function progress(name: string, sent: number, size: number) {
  if (!isTTY() && !process.stderr.isTTY) return;
  process.stderr.write(`\r${name.slice(0, 40)}  ${Math.min(100, Math.floor((sent / Math.max(size, 1)) * 100))}% of ${fmt(size)}   `);
}
const done = () => { if (process.stderr.isTTY) process.stderr.write("\n"); };

async function call(method: string, path: string, body?: unknown) {
  const r = await request("files", method, path, body === undefined ? {} : { body });
  if (!r.ok) { const e = new Error(await errorText("files", r)) as Error & { status: number }; e.status = r.status; throw e; }
  return r.status === 204 ? null : r.json() as Promise<any>;
}
async function putPart(url: string, blob: Blob) {
  for (let a = 0; ; a++) {
    const r = await fetch(url, { method: "PUT", body: blob }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }) as Response);
    if (r.ok) return;
    if (r.status === 403) throw Object.assign(new Error("part URL expired"), { status: 403 }); // the caller gets a fresh one
    if (a >= 4 || (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429)) throw Object.assign(new Error(`part upload failed (${r.status})`), { status: r.status });
    await Bun.sleep(retryMs() * 2 ** a);
  }
}

/** A file of any size → Files. Small: one request. Big: direct parts to storage (4 at a time) or parts through Files; what
 *  arrived is remembered, so running the same command again sends only what's missing. */
export async function uploadFile(path: string, o: { expires?: string; max?: string; folder?: string; name?: string; small?: number; chunk?: number } = {}) {
  const SMALL_ = o.small ?? SMALL, CHUNK_ = o.chunk ?? CHUNK;
  const abs = resolve(path), st = statSync(abs, { throwIfNoEntry: false }), name = o.name ?? basename(abs);
  if (!st) throw new Error(`${path}: no such file.`);
  if (!st.isFile()) throw new Error(`${path} isn't a file${st.isDirectory() ? " (a folder: upload the files in it, e.g. vall files upload dir/*)" : ""}.`);
  const size = st.size;
  const opts = { ...(o.expires ? { expires: o.expires } : {}), ...(o.max ? { max_downloads: o.max } : {}), ...(o.folder ? { folder: o.folder } : {}) };
  if (size <= SMALL_) {
    const fd = new FormData();
    fd.append("file", Bun.file(abs), name);
    for (const [k, v] of Object.entries(opts)) fd.append(k, v);
    const r = await request("files", "POST", "/api/files", { raw: fd });
    if (!r.ok) return die(await errorText("files", r));
    return r.json() as Promise<any>;
  }
  const key = `${abs}|${size}|${Math.floor(st.mtimeMs)}`;
  const all = readJson<Record<string, Saved>>(STATE, {});
  for (const [k, v] of Object.entries(all)) if (Date.now() - v.created > KEEP_MS) delete all[k];
  const save = (v: Saved | null) => { const cur = readJson<Record<string, Saved>>(STATE, {}); if (v) cur[key] = v; else delete cur[key]; writeJson(STATE, cur); };
  let s: Saved | undefined = all[key];
  const resuming = (n: number) => info(`Resuming ${name} (${n} part${n === 1 ? "" : "s"} already sent).`);
  if (s?.mode === "direct") resuming(s.done.length);
  const file = Bun.file(abs);
  // ---- direct: parts straight to storage ----
  if (!s || s.mode === "direct") {
    let urls: Record<number, string> = {};
    if (s) {
      const need = missing(size, s.partSize!, s.done);
      try { if (need.length) for (const p of (await call("POST", `/api/direct/${s.id}/parts`, { parts: need })).parts) urls[p.n] = p.url; }
      catch { info("That upload is gone; starting over."); save(null); s = undefined; }
    }
    if (!s) {
      const r = await call("POST", "/api/direct", { name, size, ...opts }).catch((e) => { if (e.status === 501) return null; throw e; });
      if (r) { s = { mode: "direct", id: r.id, partSize: r.partSize, done: [], created: Date.now() }; save(s); for (const p of r.parts) urls[p.n] = p.url; }
    }
    if (s?.mode === "direct") {
      const ps = s.partSize!, queue = missing(size, ps, s.done);
      let sent = s.done.reduce((n, p) => n + Math.min(ps, size - (p - 1) * ps), 0);
      const worker = async () => {
        while (queue.length) {
          const n = queue.shift()!, blob = file.slice((n - 1) * ps, Math.min(n * ps, size));
          for (let a = 0; ; a++) {
            try { await putPart(urls[n]!, blob); break; }
            catch (e: any) {
              if (e.status !== 403 || a >= 2) throw e;
              urls[n] = (await call("POST", `/api/direct/${s!.id}/parts`, { parts: [n] })).parts[0].url;
            }
          }
          s!.done.push(n); save(s!); sent += blob.size; progress(name, sent, size);
        }
      };
      try { await Promise.all([worker(), worker(), worker(), worker()]); }
      catch (e) { done(); return die(`${name}: ${(e as Error).message}. Run the same command again to resume.`); }
      done();
      const r = await call("POST", `/api/direct/${s.id}/complete`).catch((e) => { if (e.status === 409 || e.status === 404) save(null); throw e; });
      save(null);
      return r;
    }
  }
  // ---- chunked: parts through Files (the server lists what arrived) ----
  const have = new Map<number, number>();
  if (s?.mode === "chunked") {
    const st2 = await call("GET", `/api/uploads/${s.id}`).catch(() => null);
    if (st2?.parts) { for (const p of st2.parts) have.set(p.n, p.size); resuming(have.size); } else { save(null); s = undefined; }
  }
  if (!s) { const r = await call("POST", "/api/uploads", { name, size, ...opts }); s = { mode: "chunked", id: r.id, done: [], created: Date.now() }; save(s); }
  let sent = 0;
  for (const n of partsOf(size, CHUNK_)) {
    const blob = file.slice((n - 1) * CHUNK_, Math.min(n * CHUNK_, size));
    if (have.get(n) !== blob.size) {
      for (let a = 0; ; a++) {
        const r = await request("files", "PUT", `/api/uploads/${s.id}/${n}`, { raw: blob }).catch(() => null);
        if (r?.ok) break;
        if (a >= 4) { done(); return die(`${name}: part ${n} failed${r ? ` (${r.status})` : ""}. Run the same command again to resume.`); }
        await Bun.sleep(retryMs() * 2 ** a);
      }
    }
    sent += blob.size; progress(name, sent, size);
  }
  done();
  const r = await call("POST", `/api/uploads/${s.id}/complete`).catch((e) => { if (e.status === 409 || e.status === 404) save(null); throw e; });
  save(null);
  return r;
}

/** vall files ls. folder: an id or "root"; "" (an empty --folder) is refused, never "every file". One page of 100 unless all;
 *  a cut-off list says so on stderr. */
export async function listFiles(o: { q?: string; bin?: boolean; folder?: string; all?: boolean }) {
  if (o.folder !== undefined && !/^(root|[1-9][0-9]{0,18})$/.test(o.folder)) throw new Error("--folder takes a folder id or root.");
  const query = { q: o.q, status: o.bin ? "bin" : undefined, folder: o.folder };
  if (o.all) return all("files", "/api/files", query, 100_000);
  const r = await api("files", "GET", "/api/files", { query: { ...query, limit: 100 } });
  if (r.nextCursor) info("More files: --all lists every page.");
  return r.data as any[];
}
export async function files(argv: string[]) {
  const p = parse(argv, { bool: ["link", "bin", "forever", "all"], alias: { o: "out", q: "query", e: "expires" }, cmds: { "upload up": "expires max folder name link", "ls list": "query bin folder all", "get download": "out",
    "rm delete": "forever", share: "expires max password to name", request: "expires max-files message password", requests: "" } });
  const [cmd, ...args] = p._;
  if (has(p, "help") || !cmd) return log(HELP);
  if (cmd === "upload" || cmd === "up") {
    if (!args.length) return die(`vall files upload <file>…\n\n${HELP}`, 2);
    if (str(p, "name") && args.length > 1) return die("--name works with one file.", 2);
    const out: any[] = [];
    for (const f of args) {
      try { out.push(await uploadFile(f, { expires: str(p, "expires"), max: str(p, "max"), folder: str(p, "folder"), name: str(p, "name") })); }
      catch (e) { return die((e as Error).message); }
      if (!has(p, "json") && !has(p, "link")) { const r = out[out.length - 1]; log(r.downloadUrl); log(r.curl); }
    }
    if (has(p, "link")) {
      const s = await api("files", "POST", "/api/shares", { body: { files: out.map((r) => r.id), ...(str(p, "expires") ? { expires: str(p, "expires") } : {}) } });
      if (has(p, "json")) return json({ files: out, share: s });
      return log(s.url);
    }
    if (has(p, "json")) return json(out.length === 1 ? out[0] : out);
    return;
  }
  if (cmd === "ls" || cmd === "list") {
    let rows: any[];
    try { rows = await listFiles({ q: str(p, "query"), bin: has(p, "bin"), folder: has(p, "folder") ? str(p, "folder") ?? "" : undefined, all: has(p, "all") }); }
    catch (e) { return die((e as Error).message, 2); }
    if (has(p, "json")) return json(rows);
    return table(rows.map((f: any) => [f.id, f.name, fmt(f.size), f.maxDownloads ? `${f.downloads}/${f.maxDownloads}` : String(f.downloads), f.expiresAt ? f.expiresAt.slice(0, 16).replace("T", " ") : "never"]),
      ["ID", "NAME", "SIZE", "DOWNLOADS", "EXPIRES"]);
  }
  if (cmd === "get" || cmd === "download") {
    const id = args[0] ?? die("vall files get <id> [-o file]", 2);
    const meta = await api("files", "GET", `/api/files/${id}`);
    // the name came from whoever uploaded it: without -o it never replaces a file here (.bashrc sent through an upload request)
    if (!str(p, "out") && (existsSync(basename(meta.name)) || /^\.{0,2}$/.test(basename(meta.name)))) return die(`${basename(meta.name) || "."} exists here: pass -o <file> to say where to save it.`, 2);
    const r = await request("files", "GET", `/api/files/${id}/download`, { headers: { accept: "application/octet-stream" } });
    if (!r.ok) return die(await errorText("files", r));
    const out = str(p, "out") ?? basename(meta.name);
    await saveTo(r, out);
    if (out === "-") return; // the bytes, nothing else (pipes)
    return has(p, "json") ? json({ id: meta.id ?? id, name: meta.name, size: meta.size, path: out }) : log(`${out}  (${fmt(meta.size)})`);
  }
  if (cmd === "rm" || cmd === "delete") {
    const id = args[0] ?? die("vall files rm <id> [--forever]", 2);
    await api("files", "DELETE", `/api/files/${id}`, { query: { permanent: has(p, "forever") ? 1 : undefined } });
    if (has(p, "json")) return json({ id, deleted: has(p, "forever") ? "forever" : "bin" });
    return log(has(p, "forever") ? "Deleted for good." : "Moved to the bin (7 days).");
  }
  if (cmd === "share") {
    if (!args.length) return die("vall files share <id>…", 2);
    const to = (str(p, "to") ?? "").split(/[\s,]+/).filter(Boolean);
    const s = await api("files", "POST", "/api/shares", { body: { files: args, ...(str(p, "name") ? { name: str(p, "name") } : {}), ...(str(p, "expires") ? { expires: str(p, "expires") } : {}),
      ...(str(p, "max") ? { max_uses: str(p, "max") } : {}), ...(str(p, "password") ? { password: str(p, "password") } : {}), ...(to.length ? { recipients: to, notify: true } : {}) } });
    if (has(p, "json")) return json(s);
    log(s.url);
    if (to.length) info(`Emailed to ${s.emailed ?? 0} of ${to.length}.`);
    return;
  }
  if (cmd === "request") {
    const name = args.join(" ").trim() || die("vall files request <name>", 2);
    const r = await api("files", "POST", "/api/requests", { body: { name, ...(str(p, "expires") ? { expires: str(p, "expires") } : {}), ...(str(p, "max-files") ? { max_files: whole(p, "max-files") } : {}),
      ...(str(p, "message") ? { message: str(p, "message") } : {}), ...(str(p, "password") ? { password: str(p, "password") } : {}) } });
    if (has(p, "json")) return json(r);
    return log(r.url);
  }
  if (cmd === "requests") {
    const r = await all("files", "/api/requests");
    if (has(p, "json")) return json(r);
    return table(r.map((x: any) => [x.id, x.name, `${x.files}/${x.maxFiles}`, x.status, x.expiresAt.slice(0, 16).replace("T", " ")]), ["ID", "NAME", "FILES", "STATUS", "OPEN UNTIL"]);
  }
  return die(`Unknown: vall files ${cmd}\n\n${HELP}`, 2);
}
