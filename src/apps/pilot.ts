// vall pilot: drive your own Chrome (the Pilot extension) through Pilot's API. Folded in from vall-pilot/cli/pilot.ts.
import { parse, has, str } from "../core/args";
import { api, appUrl, errorText, request } from "../core/http";
import { die, info, log } from "../core/out";

const HELP = `vall pilot <command> [--browser id] [--tab id] [--frame id]

  browsers                         browsers in your organization
  tabs | active-tab                tabs of your connected browser
  open <url>                       open a tab
  reload | close | activate        the tab (--tab <id>, default the active one)
  screenshot                       capture the visible tab (stored in vAll storage; prints its URL)
  text [--max N] | html | links | forms | tables | frames
  click --selector <css>           page actions need control enabled for the tab in the extension
  type --selector <css> --text <s>
  send <command.type> [json]       any allow-listed command, e.g. send page.scroll '{"toBottom":true}'
  workflows                        saved workflows (recordings)
  run-workflow <workflow id>       replay on your browser (--tab to retarget)
  runs | run <run id>              history
  ask "<task>" [--mode read|approve|auto]   the AI agent (read-only unless --mode)

--browser is needed when several of your browsers are online.
Credentials: \`vall login\`, or VALL_PILOT_API_KEY / VALL_API_KEY (a "CLI & API" key from Pilot → Settings → API keys).`;

const out = (x: unknown) => log(typeof x === "string" ? x : JSON.stringify(x, null, 2));
const num = (s: string | undefined, what: string) => {
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isInteger(n) ? n : die(`${what} must be a number.`, 2);
};

/** POST that also accepts 502: Pilot answers a failed browser command with 502 {ok:false, error}. */
async function post(path: string, body: unknown) {
  const r = await request("pilot", "POST", path, { body });
  if (r.status === 502) return r.json() as Promise<any>;
  if (!r.ok) return die(await errorText("pilot", r), r.status === 401 || r.status === 403 ? 4 : 1);
  return r.json() as Promise<any>;
}

export async function pilot(argv: string[]) {
  const p = parse(argv, { alias: { b: "browser", t: "tab" } });
  const [cmd, ...pos] = p._;
  if (has(p, "help") || !cmd || cmd === "help") return log(HELP);
  const tabId = num(str(p, "tab"), "--tab"), frameId = num(str(p, "frame"), "--frame");

  const browser = async (): Promise<string> => {
    const want = str(p, "browser");
    if (want) return want;
    const online = (await api<any[]>("pilot", "GET", "/browsers")).filter((b) => b.online && b.mine);
    if (online.length === 1) return online[0].id;
    if (!online.length) return die("None of your browsers is connected. Open Chrome with the Pilot extension.");
    return die(`Several browsers are connected; pass --browser:\n${online.map((b) => `  ${b.id}  ${b.name}`).join("\n")}`, 2);
  };
  const run = async (type: string, payload?: unknown) => {
    const r = await post(`/browsers/${encodeURIComponent(await browser())}/commands`, { type, target: { tabId, frameId }, payload });
    if (!r.ok) return die(`${r.error?.code ?? "FAILED"}: ${r.error?.message ?? ""}`);
    return r.result;
  };

  switch (cmd) {
    case "browsers": return out((await api<any[]>("pilot", "GET", "/browsers")).map((b) => ({ id: b.id, name: b.name, online: b.online, mine: b.mine, lastSeenAt: b.lastSeenAt })));
    case "tabs": return out(await run("tabs.list"));
    case "active-tab": return out(await run("tabs.getActive"));
    case "open": return out(await run("tabs.open", { url: pos[0] ?? die("vall pilot open <url>", 2), active: true }));
    case "reload": return out(await run("tabs.reload", {}));
    case "close": return out(await run("tabs.close", {}));
    case "activate": return out(await run("tabs.activate", {}));
    case "screenshot": {
      const r = await run("tabs.captureVisible", {});
      return out({ url: r.url, title: r.title, screenshotId: r.screenshotId, screenshotUrl: r.screenshotUrl });
    }
    case "frames": return out(await run("page.listFrames", {}));
    case "text": return out(await run("page.extractText", { maxChars: num(str(p, "max"), "--max") ?? 20000 }));
    case "html": return out(await run("page.extractHTML", {}));
    case "links": return out(await run("page.extractLinks", {}));
    case "forms": return out(await run("page.extractForms", {}));
    case "tables": return out(await run("page.extractTables", {}));
    case "click": return out(await run("page.click", { selector: str(p, "selector") ?? die("vall pilot click --selector <css>", 2) }));
    case "type": return out(await run("page.type", { selector: str(p, "selector") ?? die("vall pilot type --selector <css> --text <s>", 2), text: str(p, "text") ?? "" }));
    case "send": {
      const type = pos[0] ?? die("vall pilot send <command.type> [json]", 2);
      let payload: unknown;
      if (pos[1]) try { payload = JSON.parse(pos[1]); } catch { return die("The payload isn't valid JSON.", 2); }
      return out(await run(type, payload));
    }
    case "workflows": return out((await api<any[]>("pilot", "GET", "/workflows")).map((w) => ({ id: w.id, name: w.name, steps: w.steps.length, lastStatus: w.lastStatus })));
    case "run-workflow": {
      const id = pos[0] ?? die("vall pilot run-workflow <workflow id>", 2);
      const r = await post(`/workflows/${encodeURIComponent(id)}/run`, { browserId: await browser(), tabId });
      out({ runId: r.runId, ok: r.ok, result: r.answer });
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case "runs": return out((await api("pilot", "GET", "/runs")).data.map((r: any) => ({ id: r.id, kind: r.kind, title: r.title, status: r.status, createdAt: r.createdAt })));
    case "run": return out(await api("pilot", "GET", `/runs/${encodeURIComponent(pos[0] ?? die("vall pilot run <run id>", 2))}`));
    case "ask": {
      const prompt = pos.join(" ") || die('vall pilot ask "<task>"', 2);
      const mode = str(p, "mode") ?? "read";
      if (!["read", "approve", "auto"].includes(mode)) return die("--mode is read, approve or auto.", 2);
      const { runId } = await api("pilot", "POST", "/agent/run", { body: { browserId: await browser(), tabId, prompt, mode } });
      for (let since = 0, asked = false; ;) {
        const e = await api("pilot", "GET", "/agent/events", { query: { runId, since } });
        since = e.cursor;
        for (const ev of e.events) {
          if (ev.type === "tool") info(`${ev.ok ? "✓" : "✗"} ${ev.tool} ${ev.resultSummary ?? ""}`);
          if (ev.type === "awaiting_approval" && !asked) { asked = true; info(`needs approval in the web UI: ${appUrl("pilot")}/agent?run=${runId}`); }
          if (ev.type === "done") return out(ev.answer);
          if (ev.type === "error") return die(`${ev.code}: ${ev.message}`);
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    default: return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
  }
}
