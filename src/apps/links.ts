// vall links: short links (links.vall.fyi /api/v1). Port of ClearLink's CLI (shorten, inspect, list, enable/disable, seal,
// delete, analytics, import/export) plus `receipt verify`, the offline check of a sealed link's Ed25519 receipt.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parse, has, str, whole } from "../core/args";
import { all, api, errorText, request } from "../core/http";
import { die, json, log, table } from "../core/out";

const HELP = `vall links <command>

  shorten <url> [--code c] [--title t] [--tags a,b] [--campaign id] [--org-site] [--expires ISO] [--max-clicks N]
  list [-q text] [--tag t] [--filter live|paused|expired|broken|…] [--sort new|clicks|last|code] [--limit N]
  get <code|id>                         one link: destination, state, rules, health
  pause | resume <code|id>              visitors see "Link paused" while it's paused
  check <code|id>                       blocklist + destination check now
  seal <code|id>                        freeze the destination and get a signed receipt
  delete <code|id> --yes                the code is never reused
  stats <code|id> [--from YYYY-MM-DD] [--to YYYY-MM-DD]
  campaigns                             campaigns with their links and clicks
  export [--tag t] [--filter f] [-o file.csv]
  import <file.csv>                     Bitly/Rebrandly/Short.io/vAll columns; the same file twice adds nothing
  receipt verify <receipt.json> [--key key.pem]   offline check of a sealed link's receipt

Global: --json prints raw JSON.`;
const enc = encodeURIComponent;
const need = (x: string | undefined, usage: string) => x ?? die(usage, 2);
const state = (l: any) => [l.status, l.health?.status === "broken" ? "broken" : "", l.sealed ? "sealed" : "", l.passwordProtected ? "password" : ""].filter(Boolean).join(", ");

const RECEIPT_FIELDS = ["receipt_version", "short_url", "short_code", "destination_url", "destination_hash", "created_at", "sealed_at", "issuer", "key_id", "signature_algorithm"];
/** Checks a receipt against a public key (PEM). Returns the problems; none means valid. */
export function verifyReceipt(r: Record<string, string>, pem: string): string[] {
  const bad: string[] = [];
  for (const f of [...RECEIPT_FIELDS, "signature"]) if (typeof r[f] !== "string") bad.push(`missing field ${f}`);
  if (bad.length) return bad;
  if (r.receipt_version !== "vall-links-receipt-v1") bad.push(`unknown receipt_version ${r.receipt_version}`);
  if (r.signature_algorithm !== "ed25519") bad.push(`unsupported signature_algorithm ${r.signature_algorithm}`);
  if (r.destination_hash !== `sha256:${createHash("sha256").update(r.destination_url!).digest("hex")}`) bad.push("destination_hash doesn't match destination_url");
  const key = createPublicKey(pem);
  const kid = createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
  if (kid !== r.key_id) bad.push(`key_id ${r.key_id} isn't this key (${kid})`);
  const msg = RECEIPT_FIELDS.map((f) => `${f}=${r[f]}`).join("\n");
  if (!verify(null, Buffer.from(msg), key, Buffer.from(r.signature!, "base64"))) bad.push("signature doesn't verify");
  return bad;
}

export async function links(argv: string[]) {
  const p = parse(argv, { bool: ["org-site", "yes"], alias: { q: "query", o: "output", y: "yes" }, cmds: { shorten: "code title tags campaign org-site expires max-clicks",
    list: "query tag filter sort limit", "get inspect pause resume check seal campaigns import": "", delete: "yes", "stats analytics": "from to", export: "tag filter output", receipt: "key" } });
  const [cmd, a1, a2] = p._;
  if (has(p, "help") || !cmd) return log(HELP);
  const out = (x: unknown, text: () => void) => (has(p, "json") ? json(x) : text());
  const one = (l: any) => out(l, () => log([`${l.shortUrl} → ${l.destinationUrl}`, `  ${state(l)} · ${l.clicks} clicks${l.tags?.length ? ` · tags ${l.tags.join(", ")}` : ""}`,
    l.expiresAt ? `  expires ${l.expiresAt}` : "", l.maxClicks != null ? `  visit limit ${l.clicks}/${l.maxClicks}` : "",
    l.health ? `  destination: ${l.health.status}${l.health.httpStatus ? ` (HTTP ${l.health.httpStatus})` : ""}${l.health.reason ? `, ${l.health.reason}` : ""}` : "",
    l.sealed ? `  receipt ${l.receiptUrl}` : "", `  ${l.infoUrl}`].filter(Boolean).join("\n")));
  const id = () => enc(need(a1, `vall links ${cmd} <code|id>`));
  switch (cmd) {
    case "shorten": {
      const url = need(a1, "vall links shorten <url> [--code c]");
      const max = whole(p, "max-clicks");
      const l = await api("links", "POST", "/links", { body: { destinationUrl: url, customCode: str(p, "code"), title: str(p, "title"), campaignId: str(p, "campaign"),
        tags: str(p, "tags")?.split(",").map((t) => t.trim()).filter(Boolean), domain: has(p, "org-site") ? "org" : undefined, expiresAt: str(p, "expires"),
        maxClicks: max } });
      return out(l, () => log(l.shortUrl));
    }
    case "list": {
      const q = { q: str(p, "query"), tag: str(p, "tag"), filter: str(p, "filter"), sort: str(p, "sort") };
      const limit = Number(str(p, "limit") ?? 200); // "abc" was NaN: no page was fetched and it said "No links."
      if (!Number.isInteger(limit) || limit < 1) return die("--limit takes a whole number, 1 or more.", 2);
      const rows = await all("links", "/links", q, limit);
      return out(rows, () => rows.length ? table(rows.map((l: any) => [l.shortUrl, l.destinationUrl.length > 60 ? `${l.destinationUrl.slice(0, 59)}…` : l.destinationUrl, state(l), l.clicks]), ["SHORT URL", "DESTINATION", "STATE", "CLICKS"]) : log("No links."));
    }
    case "get": case "inspect": return one(await api("links", "GET", `/links/${id()}`));
    case "pause": case "resume": case "check": case "seal": return one(await api("links", "POST", `/links/${id()}/${cmd}`));
    case "delete": {
      if (!has(p, "yes")) return die(`Deleting ${a1 ?? "a link"} is permanent and its code is never reused. Run again with --yes.`, 2);
      await api("links", "DELETE", `/links/${id()}`);
      return out({ deleted: a1 }, () => log(`Deleted ${a1}.`));
    }
    case "stats": case "analytics": {
      const s = await api("links", "GET", `/links/${id()}/analytics`, { query: { from: str(p, "from"), to: str(p, "to") } });
      const top = (xs: any[]) => xs.slice(0, 5).map((x) => `${x.k} ${x.n}`).join(", ") || "–";
      return out(s, () => log([`${s.clicks} clicks, ${s.unique} unique visitors (${String(s.from).slice(0, 10)} – ${String(s.to).slice(0, 10)})`,
        `  countries  ${top(s.countries)}`, `  referrers  ${top(s.referrers)}`, `  devices    ${top(s.devices)}`, `  browsers   ${top(s.browsers)}`].join("\n")));
    }
    case "campaigns": {
      const r = await api("links", "GET", "/campaigns");
      return out(r.data, () => r.data.length ? table(r.data.map((k: any) => [k.id, k.name, k.utm.campaign ?? "", k.links, k.clicks]), ["ID", "NAME", "UTM_CAMPAIGN", "LINKS", "CLICKS"]) : log("No campaigns."));
    }
    case "export": {
      const res = await request("links", "GET", "/links/export", { query: { tag: str(p, "tag"), filter: str(p, "filter") }, headers: { accept: "text/csv" } });
      if (!res.ok) return die(await errorText("links", res));
      const csv = await res.text(), file = str(p, "output");
      if (file) { writeFileSync(file, csv); return out({ path: file, links: csv.trimEnd().split("\n").length - 1 }, () => log(`Wrote ${csv.trimEnd().split("\n").length - 1} links to ${file}.`)); }
      return process.stdout.write(csv);
    }
    case "import": {
      const file = need(a1, "vall links import <file.csv>");
      const r = await api("links", "POST", "/links/import", { raw: readFileSync(file), headers: { "content-type": "text/csv" } });
      return out(r, () => log([`${r.created} created, ${r.existing} already there, ${r.failed.length} refused.`, ...r.failed.slice(0, 20).map((e: any) => `  row ${e.row}: ${e.error}`)].join("\n")));
    }
    case "receipt": {
      if (a1 !== "verify") return die("vall links receipt verify <receipt.json> [--key key.pem]", 2);
      const r = JSON.parse(readFileSync(need(a2, "vall links receipt verify <receipt.json>"), "utf8"));
      let pem = str(p, "key") ? readFileSync(str(p, "key")!, "utf8") : "";
      if (!pem) {
        const issuer = String(r.issuer ?? "");
        if (!/^https:\/\/[a-z0-9.-]+$/i.test(issuer)) return die(`The receipt's issuer "${issuer}" isn't an https origin; pass --key key.pem.`);
        const res = await fetch(`${issuer}/.well-known/links-receipt-key.pem`);
        if (!res.ok) return die(`Couldn't fetch ${issuer}'s key (HTTP ${res.status}); pass --key key.pem.`);
        pem = await res.text();
      }
      const bad = verifyReceipt(r, pem);
      if (bad.length) { out({ valid: false, problems: bad }, () => log(`INVALID\n${bad.map((b) => `  ${b}`).join("\n")}`)); process.exitCode = 1; return; }
      return out({ valid: true, shortUrl: r.short_url, destination: r.destination_url, sealedAt: r.sealed_at }, () =>
        log(`Valid: ${r.short_url} → ${r.destination_url}\n  sealed ${r.sealed_at} by ${r.issuer} (key ${r.key_id})`));
    }
    default: return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
  }
}
