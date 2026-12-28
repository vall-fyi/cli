// vall feedback "<text>" [--app image] [--url …]: a note to the people who build vAll. The vall MCP server sends the same (vall_feedback).
import { parse, has, str } from "../core/args";
import { errorText, request } from "../core/http";
import { CliError, die, json, log } from "../core/out";
import { VERSION } from "../version";

export type Feedback = { message: string; app: string; url?: string };
/** Sends it to accounts (POST /api/v1/feedback). mcp: the name the connected agent gave itself. */
export async function sendFeedback(f: Feedback, mcp?: { agent: string }): Promise<{ num: number; duplicate: boolean }> {
  const { url, ...rest } = f; // a link's ? and # can carry a token (invites, shares, a Pass key): only the page is sent
  const res = await request("accounts", "POST", "/feedback", { body: { ...rest, ...(url ? { url: url.split(/[?#]/)[0] } : {}), version: VERSION, ...(mcp?.agent ? { agent: mcp.agent } : {}) },
    headers: mcp ? { "x-vall-via": "mcp" } : {}, signal: AbortSignal.timeout(30_000) });
  if (res.status === 404) throw new CliError("vAll doesn't take feedback here yet. Nothing was sent; try again another day.");
  if (res.status === 429) throw new CliError("That's enough feedback for one hour (20). Nothing was sent; try again later.");
  if (!res.ok) throw new CliError(await errorText("feedback", res), res.status === 401 || res.status === 403 ? 4 : 1);
  return res.json() as Promise<{ num: number; duplicate: boolean }>;
}
export const thanks = (r: { num: number; duplicate: boolean }) => r.duplicate ? `Already sent today as #${r.num}; it counts once.` : `Sent as #${r.num}. Thank you.`;

export async function feedback(argv: string[]) {
  const p = parse(argv, { cmds: { "": "app url" } });
  if (has(p, "help")) return log(`vall feedback "<text>" [--app <app>] [--url <page>]

Tells the people who build vAll what is broken or missing. Without --app it is about vall itself.
No passwords, keys or customer data, please.

  vall feedback "I can't rename a layer" --app image`);
  const message = p._.join(" ").trim();
  if (!message) return die('Say what is broken or missing: vall feedback "<text>" --app <app>', 2);
  const r = await sendFeedback({ message, app: str(p, "app") ?? "vall", ...(str(p, "url") ? { url: str(p, "url") } : {}) });
  if (has(p, "json")) return json(r);
  log(thanks(r));
}
