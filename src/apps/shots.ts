// vall shots: capture a page to a file, or list recent captures. Folded in from vall-shots/src/cli.mjs.
import { parse, has, str } from "../core/args";
import { api, errorText, request } from "../core/http";
import { cut, die, log, table } from "../core/out";

const FLAGS: Record<string, string> = { format: "format", device: "device", width: "width", height: "height", selector: "selector", "wait-for": "waitFor",
  hide: "hide", delay: "delay", paper: "paper", margin: "margin", cache: "cache" };
const SWITCHES: Record<string, string> = { full: "fullPage", dark: "dark", landscape: "landscape", "block-ads": "blockAds", "block-cookies": "blockCookieBanners", scroll: "scrollLazy" };
const HELP = `vall shots <url> [-o file|-] [--format png|jpeg|webp|pdf] [--device desktop|laptop|hd|iphone-15|pixel-8|ipad-pro-11]
             [--width px] [--height px] [--full] [--dark] [--selector css] [--wait-for css|ms] [--hide css] [--delay ms]
             [--block-ads] [--block-cookies] [--scroll] [--paper A4|Letter] [--landscape] [--margin mm] [--cache seconds]
vall shots list                       recent captures`;

export async function shots(argv: string[]) {
  const p = parse(argv, { bool: Object.keys(SWITCHES), alias: { o: "out" } });
  const [first] = p._;
  if (has(p, "help") || !first) return log(HELP);
  if (first === "list") {
    const r = cut(await api("shots", "GET", "/captures", { query: { limit: 20 } }));
    if (has(p, "json")) return log(JSON.stringify(r.data, null, 2));
    return table(r.data.map((c: any) => [c.id, c.status, c.format, c.createdAt.slice(0, 16).replace("T", " "), c.url]));
  }
  const q: Record<string, string> = { url: first };
  for (const [k, v] of Object.entries(p.f)) {
    if (FLAGS[k] && typeof v === "string") q[FLAGS[k]!] = v;
    else if (SWITCHES[k] && v === true) q[SWITCHES[k]!] = "true";
    else if (!["out", "json", "help"].includes(k)) return die(`Unknown option --${k}.\n\n${HELP}`, 2);
  }
  const r = await request("shots", "GET", "/shot", { query: q, headers: { accept: "*/*" } });
  if (!r.ok) return die(await errorText("shots", r));
  const ext = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "application/pdf": "pdf" } as Record<string, string>)[r.headers.get("content-type") ?? ""] ?? "bin";
  const out = str(p, "out") ?? `${new URL(first.includes("://") ? first : `https://${first}`).hostname}.${ext}`;
  if (out === "-") return void await Bun.write(Bun.stdout, await r.arrayBuffer()); // -o -: the image to stdout, nothing else
  await Bun.write(out, await r.arrayBuffer());
  if (has(p, "json")) return log(JSON.stringify({ path: out, id: r.headers.get("x-capture-id"), contentType: r.headers.get("content-type"), cached: r.headers.get("x-cache") === "HIT" }, null, 2));
  log(`${out}  (${r.headers.get("x-capture-id")}${r.headers.get("x-cache") === "HIT" ? ", from cache" : ""})`);
}
