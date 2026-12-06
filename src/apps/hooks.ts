// vall hooks: forward live webhook requests to a local server, tail, list, replay. Folded in from vall-hooks/src/cli.mjs.
import { parse, has, str } from "../core/args";
import { api, errorText, request } from "../core/http";
import { CliError, die, info, log } from "../core/out";

const HELP = `vall hooks <command>

  list [hk_endpoint]                            endpoints, or an endpoint's latest requests
  listen <hk_endpoint> --forward <url> [--respond]
                                                forward live requests to a local server
  tail <hk_endpoint>                            print live requests
  replay <request id> --to <url>                send a captured request again from this machine

--respond: the sender gets your local server's response (set "Wait for a live response" on the endpoint).`;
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
  const p = parse(argv, { bool: ["respond"] });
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
    const r = await api<{ data: Req[] }>("hooks", "GET", `/endpoints/${id}/requests`, { query: { limit: 30 } });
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
      log(`${line(r)} → ${to}  ${res.status} (${Date.now() - t0} ms)\n${text.slice(0, 2000)}`);
      if (!res.ok) process.exitCode = 1;
    } catch (e) { die(`${to} failed: ${(e as Error).message}`); }
    return;
  }
  if (cmd !== "listen" && cmd !== "tail") return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
  const forward = str(p, "forward"), respond = has(p, "respond");
  if (!HK.test(id ?? "") || (cmd === "listen" && !forward)) return die(cmd === "listen" ? "vall hooks listen <hk_endpoint> --forward <http://localhost:port/path> [--respond]" : "vall hooks tail <hk_endpoint>", 2);

  async function handle(r: Req) {
    const url = new URL(forward!);
    if (r.path !== "/") url.pathname = url.pathname.replace(/\/+$/, "") + r.path;
    if (r.query) url.search = url.search ? `${url.search}&${r.query}` : `?${r.query}`;
    let out: Record<string, unknown> = { status: 502, headers: {}, body: "" };
    const t0 = Date.now();
    try {
      const res = await fetch(...outgoing(r, r.bodyBase64, "base64", url));
      const buf = Buffer.from(await res.arrayBuffer());
      out = { status: res.status, headers: Object.fromEntries([...res.headers].filter(([k]) => !HOP.test(k) && k !== "content-encoding")), body: buf.toString("base64"), bodyEncoding: "base64" };
      log(`${time()}  ${line(r)}  → ${res.status} (${Date.now() - t0} ms)`);
    } catch (e) {
      out = { status: 502, headers: {}, body: Buffer.from(`vall hooks: ${url.origin} failed: ${(e as Error).message}`).toString("base64"), bodyEncoding: "base64" };
      log(`${time()}  ${r.method.padEnd(6)} ${r.path}  → error: ${(e as Error).message}`);
    }
    if (respond && r.pending) {
      const a = await request("hooks", "POST", `/requests/${r.id}/respond`, { body: { ...out, status: Math.min(Math.max(Number(out.status), 200), 599) } }).catch((e) => ({ ok: false, status: 0, statusText: (e as Error).message }) as any);
      if (!a.ok) log(`           (couldn't answer the sender: ${a.status ?? ""} ${a.statusText})`);
    }
  }
  async function stream() {
    const res = await request("hooks", "GET", `/endpoints/${id}/stream`, { headers: { accept: "text/event-stream" } });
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
        if (ev === "ready") {
          const x = JSON.parse(data);
          info(cmd === "tail" ? `Tailing ${x.name} (${x.url})` : `Listening on ${x.name} (${x.url}) → ${forward}${respond ? (x.holdSeconds ? `, answering senders (waits ${x.holdSeconds} s)` : "\n  --respond needs \"Wait for a live response\" set on the endpoint") : ""}`);
        } else if (ev === "request" && cmd === "tail") {
          const r = JSON.parse(data) as Req;
          log(`${time()}  ${line(r)}  ${r.size} B  ${r.id}${r.verified === false ? "  (signature failed)" : ""}`);
        } else if (ev === "request") handle(JSON.parse(data)).catch((e) => info(String(e)));
      }
    }
    throw new Error("stream closed");
  }
  for (let wait = 1; ; wait = Math.min(wait * 2, 30)) {
    try { await stream(); } catch (e) { if (e instanceof CliError) throw e; info(`${time()}  disconnected (${(e as Error).message}), reconnecting in ${wait} s`); }
    await Bun.sleep(wait * 1000);
  }
}
