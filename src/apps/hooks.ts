// vall hooks: forward live webhook requests to a local server, tail, list, replay. Folded in from vall-hooks/src/cli.mjs.
import { parse, has, str } from "../core/args";
import { api, errorText, request } from "../core/http";
import { CliError, cut, die, info, log } from "../core/out";

const HELP = `vall hooks <command>

  list [hk_endpoint]                            endpoints, or an endpoint's latest requests
  listen <hk_endpoint> --forward <url> [--respond]
                                                forward live requests to a local server
  listen hk_a=<url> hk_b=<url> …                several endpoints at once, one target each
  exec <hk_endpoint> [--respond] -- <cmd> [args…]
                                                run a local command per request (no shell): body on
                                                stdin, HOOKS_METHOD/PATH/QUERY/HEADERS/REQUEST_ID set
  tail <hk_endpoint>                            print live requests
  replay <request id> --to <url>                send a captured request again from this machine

--respond: the sender gets your local server's response, or the command's output (exit 0 → 200, else 500);
           set "Wait for a live response" on the endpoint.
--strip-prefix /github: /github/push is forwarded as /push.   --no-path: don't append the request's sub-path.
exec runs one request at a time, at most 30 s each; output over 64 KB is cut.`;
const HK = /^hk_[0-9a-zA-Z]+$/;
const HOP = /^(host|content-length|connection|keep-alive|transfer-encoding|accept-encoding|upgrade)$/i;
const time = () => new Date().toTimeString().slice(0, 8);
type Req = { id: string; method: string; path: string; query?: string; headers: [string, string][]; body?: string; bodyBase64?: string; bodyEncoding?: string; size?: number; verified?: boolean; pending?: boolean; receivedAt?: string; responseStatus?: number };
const line = (r: Req) => `${r.method.padEnd(6)} ${r.path}${r.query ? "?" + r.query : ""}`;

/** Same method, headers and body as captured; hop-by-hop headers dropped. */
function outgoing(r: Req, body: string | undefined, enc: string | undefined, url: URL | string): [string, RequestInit] {
  const headers = new Headers();
  for (const [k, v] of r.headers) if (!HOP.test(k)) try { headers.append(k, v); } catch {}
  headers.set("x-hooks-request-id", r.id);
  return [String(url), { method: r.method, headers, body: ["GET", "HEAD"].includes(r.method) ? undefined : Buffer.from(body ?? "", enc === "base64" ? "base64" : "utf8"),
    redirect: "manual", signal: AbortSignal.timeout(55_000) }];
}

export async function hooks(argv: string[]) {
  const p = parse(argv, { bool: ["respond", "no-path"], cmds: { "list tail": "", listen: "forward respond strip-prefix no-path", exec: "respond", replay: "to" } });
  const [cmd, id] = p._;
  if (has(p, "help") || !cmd) return log(HELP);
  if (cmd === "list" && !id) {
    const r = await api<{ data: any[] }>("hooks", "GET", "/endpoints");
    if (has(p, "json")) return log(JSON.stringify(r.data, null, 2));
    for (const e of r.data) log(`${e.id}  ${String(e.name).padEnd(24)} ${String(e.requestCount).padStart(6)} requests  ${e.url}${e.enabled ? "" : "  (paused)"}`);
    return;
  }
  if (cmd === "list") {
    if (!HK.test(id!)) return die("vall hooks list [hk_endpoint]", 2);
    const r = cut(await api<{ data: Req[]; nextCursor?: string | null }>("hooks", "GET", `/endpoints/${id}/requests`, { query: { limit: 30 } }));
    if (has(p, "json")) return log(JSON.stringify(r.data, null, 2));
    for (const x of r.data) log(`${x.receivedAt!.slice(0, 19).replace("T", " ")}  ${line(x)}  → ${x.responseStatus ?? "-"}  ${x.id}`);
    return;
  }
  if (cmd === "replay") {
    const to = str(p, "to");
    if (!id || !to) return die("vall hooks replay <request id> --to <url>", 2);
    const r = await api<Req>("hooks", "GET", `/requests/${id.replace(/^gid:\/\/vall\/hooks\/Request\//, "")}`);
    const t0 = Date.now();
    try {
      const res = await fetch(...outgoing(r, r.body, r.bodyEncoding, to)), text = await res.text();
      if (has(p, "json")) log(JSON.stringify({ id: r.id, to, status: res.status, ms: Date.now() - t0, body: text.slice(0, 2000) }, null, 2));
      else log(`${line(r)} → ${to}  ${res.status} (${Date.now() - t0} ms)\n${text.slice(0, 2000)}`);
      if (!res.ok) process.exitCode = 1;
    } catch (e) { die(`${to} failed: ${(e as Error).message}`); }
    return;
  }
  if (cmd !== "listen" && cmd !== "tail" && cmd !== "exec") return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
  const respond = has(p, "respond"), strip = (str(p, "strip-prefix") ?? "").replace(/\/+$/, ""), keepPath = !has(p, "no-path");
  // listen: one endpoint with --forward, or several hk_…=url pairs (one stream each).
  const pairs: [string, string | undefined][] = cmd === "listen" && !str(p, "forward") ? p._.slice(1).map((a) => a.split(/=(.*)/s) as [string, string]) : [[id ?? "", str(p, "forward")]];
  // --forward localhost:3000/x or :3000 (no scheme, as other webhook CLIs take it) → http://…; it parsed as scheme "localhost:"
  for (const pr of pairs) if (pr[1]) {
    const t = /^[a-z][a-z0-9+.-]*:\/\//i.test(pr[1]) ? pr[1] : `http://${pr[1].replace(/^:/, "localhost:")}`;
    if (!URL.canParse(t) || !/^https?:$/.test(new URL(t).protocol)) return die(`${pr[1]} isn't an http(s) URL to forward to.`, 2);
    pr[1] = t;
  }
  const run = cmd === "exec" ? p.rest : null;
  if (!pairs.length || pairs.some(([e, f]) => !HK.test(e) || (cmd === "listen" && !f)) || (cmd === "exec" && !run?.length))
    return die(cmd === "listen" ? "vall hooks listen <hk_endpoint> --forward <http://localhost:port/path> [--respond]\n       vall hooks listen hk_a=http://localhost:3000 hk_b=http://localhost:4000/hooks"
      : cmd === "exec" ? "vall hooks exec <hk_endpoint> [--respond] -- <command> [args…]" : "vall hooks tail <hk_endpoint>", 2);

  async function answer(r: Req, out: Record<string, unknown>) {
    if (!respond || !r.pending) return;
    const a = await request("hooks", "POST", `/requests/${r.id}/respond`, { body: { ...out, status: Math.min(Math.max(Number(out.status), 200), 599) } }).catch((e) => ({ ok: false, status: 0, statusText: (e as Error).message }) as any);
    if (!a.ok) log(`           (couldn't answer the sender: ${a.status ?? ""} ${a.statusText})`);
  }
  async function forwardTo(target: string, r: Req) {
    const url = new URL(target);
    const path = strip && (r.path === strip || r.path.startsWith(`${strip}/`)) ? r.path.slice(strip.length) || "/" : r.path;
    if (keepPath && path !== "/") url.pathname = url.pathname.replace(/\/+$/, "") + path;
    if (r.query) url.search = url.search ? `${url.search}&${r.query}` : `?${r.query}`;
    let out: Record<string, unknown>;
    const t0 = Date.now();
    try {
      const res = await fetch(...outgoing(r, r.bodyBase64, "base64", url));
      const buf = Buffer.from(await res.arrayBuffer());
      out = { status: res.status, headers: Object.fromEntries([...res.headers].filter(([k]) => !HOP.test(k) && k !== "content-encoding")), body: buf.toString("base64"), bodyEncoding: "base64" };
      log(`${time()}  ${line(r)}  → ${pairs.length > 1 ? url.origin + " " : ""}${res.status} (${Date.now() - t0} ms)`);
    } catch (e) {
      out = { status: 502, headers: {}, body: Buffer.from(`vall hooks: ${url.origin} failed: ${(e as Error).message}`).toString("base64"), bodyEncoding: "base64" };
      log(`${time()}  ${r.method.padEnd(6)} ${r.path}  → error: ${(e as Error).message}`);
    }
    await answer(r, out);
  }
  // exec: the command runs once per request, one at a time, without a shell; the body on stdin, the request in HOOKS_* variables.
  // Output is capped at 64 KB and a run at 30 s. With --respond, stdout answers the sender (exit 0 → 200, else 500).
  let chain = Promise.resolve();
  const execFor = (r: Req) => { chain = chain.then(() => execOne(r)).catch((e) => { info(String(e)); }); };
  async function execOne(r: Req) {
    const t0 = Date.now(), cap = 64 * 1024;
    const env = { ...process.env, HOOKS_REQUEST_ID: r.id, HOOKS_METHOD: r.method, HOOKS_PATH: r.path, HOOKS_QUERY: r.query ?? "",
      HOOKS_HEADERS: JSON.stringify(r.headers), HOOKS_CONTENT_TYPE: r.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "" };
    const proc = Bun.spawn(run!, { env, stdin: Buffer.from(r.bodyBase64 ?? "", "base64"), stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill(), 30_000);
    const read = async (s: ReadableStream<Uint8Array>) => { const parts: Uint8Array[] = []; let n = 0;
      for await (const c of s) { if (n < cap) { parts.push(c.subarray(0, cap - n)); n += c.length; } } return Buffer.concat(parts); };
    const [out, err] = await Promise.all([read(proc.stdout), read(proc.stderr)]);
    const code = await proc.exited; clearTimeout(timer);
    log(`${time()}  ${line(r)}  → exit ${code} (${Date.now() - t0} ms)${err.length ? `\n${err.toString("utf8").trimEnd()}` : ""}`);
    if (!respond) process.stdout.write(out);
    await answer(r, { status: code === 0 ? 200 : 500, headers: { "content-type": "text/plain; charset=utf-8" }, body: out.toString("base64"), bodyEncoding: "base64" });
  }
  // The last request each endpoint gave, so a reconnect first gets what came in meanwhile (every Hooks deploy cuts the stream).
  const last = new Map<string, string>();
  async function stream(ep: string, target: string | undefined) {
    const res = await request("hooks", "GET", `/endpoints/${ep}/stream${last.has(ep) ? `?after=${last.get(ep)}` : ""}`, { headers: { accept: "text/event-stream" } });
    if ([401, 403, 404].includes(res.status)) die(await errorText("hooks", res), 4);
    if (!res.ok || !res.body) throw new Error(`stream: HTTP ${res.status}`);
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      for (let i; (i = buf.indexOf("\n\n")) >= 0;) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: ?(.*)$/m.exec(block)?.[1], data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
        if (ev === "request") last.set(ep, (JSON.parse(data) as Req).id);
        if (ev === "ready") {
          const x = JSON.parse(data);
          if (x.lastId && !last.has(ep)) last.set(ep, x.lastId); // cut before its first request: nothing missed either
          const hold = respond ? (x.holdSeconds ? `, answering senders (waits ${x.holdSeconds} s)` : "\n  --respond needs \"Wait for a live response\" set on the endpoint") : "";
          info(cmd === "tail" ? `Tailing ${x.name} (${x.url})` : cmd === "exec" ? `Running ${run!.join(" ")} for each request to ${x.name} (${x.url})${hold}` : `Listening on ${x.name} (${x.url}) → ${target}${hold}`);
        } else if (ev === "request" && cmd === "tail") {
          const r = JSON.parse(data) as Req;
          log(`${time()}  ${line(r)}  ${r.size} B  ${r.id}${r.verified === false ? "  (signature failed)" : ""}`);
        } else if (ev === "request" && cmd === "exec") execFor(JSON.parse(data));
        else if (ev === "request") forwardTo(target!, JSON.parse(data)).catch((e) => info(String(e)));
      }
    }
    throw new Error("stream closed");
  }
  await Promise.all(pairs.map(async ([ep, target]) => {
    for (let wait = 1; ; wait = Math.min(wait * 2, 30)) {
      try { await stream(ep, target); } catch (e) { if (e instanceof CliError) throw e; info(`${time()}  ${ep} disconnected (${(e as Error).message}), reconnecting in ${wait} s`); }
      await Bun.sleep(wait * 1000);
    }
  }));
}
