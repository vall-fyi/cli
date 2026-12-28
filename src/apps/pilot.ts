// vall pilot: drive your own Chrome (the Pilot extension) through Pilot's API. Folded in from vall-pilot/cli/pilot.ts.
import { parse, has, str, type Parsed } from "../core/args";
import { pairs } from "./notify";
import { api, appUrl, errorText, request } from "../core/http";
import { cut, die, info, log } from "../core/out";
import { createInterface } from "node:readline/promises";
import { writeFileSync } from "node:fs";

const HELP = `vall pilot <command> [--browser id] [--tab id] [--frame id]

  health                           who the key acts as and which of your browsers are online
  browsers                         browsers in your organization
  tabs | active-tab                tabs of your connected browser
  open <url>                       open a tab
  reload | close | activate        the tab (--tab <id>, default the active one)
  screenshot                       capture the visible tab (stored in vAll storage; prints its URL)
  text [--max N] | html | links | forms | tables | frames
  click --selector <css>           page actions need control enabled for the tab in the extension
  type --selector <css> --text <s>
  picker [--wait S]                pick an element in the tab with the mouse; prints its selector and attributes
  route --block <url pattern>      block requests in the tab (* is a wildcard; debugger features on in the extension)
  route --fulfill <url pattern> [--status N] [--content-type T] [--body S]   answer them with a fake response
  unroute                          remove the tab's routes
  frame [-o file.jpg]              one live-view picture of the tab (not stored)
  send <command.type> [json]       any allow-listed command, e.g. send page.scroll '{"toBottom":true}'
  workflows                        saved workflows (recordings)
  run-workflow <workflow id>       replay on your browser (--tab to retarget; --input name=value … fills {{name}})
                                   --hosted: on a fresh hosted browser instead; waits for the run (--minutes N caps it)
  hosted [list]                    hosted browser sessions and this month's minutes
  hosted start [--minutes N]       start a hosted browser (prints its session; --wait until its browser is online)
  hosted end <session id>          end a hosted browser
  runs | run <run id>              history (a run's answer and every step)
  trace <run id> [-o file.json]    a run's trace: steps, commands, screenshots, console and network in time order
  console | network [--tab id]     console messages / network requests the browser reported
  ask "<task>" [--mode read|approve|auto] [--screenshot] [--max-steps N] [--json]
                                   the AI agent (read-only unless --mode). "/name …" uses a saved prompt.
                                   In approve mode it asks you here (y/n) when stdin is a terminal.
  prompts                          your saved prompts
  prompt save <name> "<text>" | prompt rm <name>
  schedules                        scheduled runs (vAll Cron jobs)
  schedule add --name <n> --cron "<expr>" (--prompt "<task>" | --workflow <id>) [--mode read|auto] [--url <start page>] [--tz <zone>]
  schedule pause|resume|run|rm <schedule id>

--browser is needed when several of your browsers are online.
Credentials: \`vall login\`, or VALL_PILOT_API_KEY / VALL_API_KEY (a "CLI & API" key from Pilot → Settings → API keys).`;

const out = (x: unknown) => log(typeof x === "string" ? x : JSON.stringify(x, null, 2));
const num = (s: string | undefined, what: string) => {
  if (s === undefined) return undefined;
  const n = Number(s);
  return s.trim() && Number.isInteger(n) ? n : die(`${what} must be a number.`, 2);
};

/** POST that also accepts 422: Pilot answers a refused or failed browser command with 422 {ok:false, error}. */
async function post(path: string, body: unknown) {
  const r = await request("pilot", "POST", path, { body });
  if (r.status === 422) return r.json() as Promise<any>;
  if (!r.ok) return die(await errorText("pilot", r), r.status === 401 || r.status === 403 ? 4 : 1);
  return r.json() as Promise<any>;
}

export const SPEC = { multi: ["input"], bool: ["hosted", "wait", "screenshot"], alias: { b: "browser", t: "tab", o: "out" }, common: "browser tab frame", cmds: {
  text: "max", click: "selector", type: "selector text", picker: "wait", route: "block fulfill status content-type body", "frame trace": "out", "run-workflow": "input hosted minutes", hosted: "minutes wait",
  "console network": "limit", ask: "mode screenshot max-steps", schedule: "name cron prompt workflow mode url tz", "": "" } };
/** run-workflow's body: --input name=value (repeatable) → inputs for the workflow's {{name}} placeholders. */
export const runBody = (p: Parsed, browserId: string, tabId?: number) =>
  ({ browserId, tabId, inputs: p.multi.input?.length ? pairs(p.multi.input, "--input") : undefined });

export async function pilot(argv: string[]) {
  const p = parse(argv, SPEC);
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
    case "health": {
      const me = await api<any>("pilot", "GET", "/whoami"), bs = await api<any[]>("pilot", "GET", "/browsers");
      return out({ ok: true, url: appUrl("pilot"), user: me.email ?? me.user, org: me.orgHandle ?? me.org, role: me.role, scopes: me.scopes,
        browsers: bs.filter((b) => b.mine).map((b) => ({ id: b.id, name: b.name, online: b.online, extensionVersion: b.extensionVersion })) });
    }
    case "picker": {
      const sel = async () => { const r = await post(`/browsers/${encodeURIComponent(await browser())}/commands`, { type: "page.getSelectedElement", target: { tabId, frameId } }); return r.ok ? r.result : null; };
      const before = JSON.stringify(await sel()); // extensions before 2.3 keep the last pick
      await run("page.startElementPicker", {});
      info("Click an element in the tab (Esc cancels)…");
      const end = Date.now() + (num(str(p, "wait"), "--wait") ?? 60) * 1000;
      while (Date.now() < end) {
        const el = await sel();
        if (el?.selector && JSON.stringify(el) !== before) return out({ selector: el.selector, tag: el.tag, text: String(el.innerText ?? "").slice(0, 200), attributes: el.attributes, xpath: el.xpath });
        await new Promise((res) => setTimeout(res, 1000));
      }
      await run("page.stopElementPicker", {}).catch(() => {});
      return die("Nothing was picked in time.");
    }
    case "route": {
      const block = str(p, "block"), fulfill = str(p, "fulfill");
      if (!block === !fulfill) return die("vall pilot route --block <pattern> | --fulfill <pattern> [--status N] [--body S]", 2);
      const route = block ? { url: block, action: "block" } : { url: fulfill, action: "fulfill", status: num(str(p, "status"), "--status") ?? 200, contentType: str(p, "content-type"), body: str(p, "body") ?? "" };
      return out(await run("network.route", { routes: [route], append: true }));
    }
    case "unroute": return out(await run("network.unroute", {}));
    case "frame": {
      const r = await request("pilot", "GET", `/browsers/${encodeURIComponent(await browser())}/frame`, { query: { tabId }, headers: { accept: "image/jpeg" } });
      if (!r.ok) return die(await errorText("pilot", r), r.status === 401 || r.status === 403 ? 4 : 1);
      const file = str(p, "out") ?? `pilot-frame-${Date.now()}.jpg`;
      writeFileSync(file, new Uint8Array(await r.arrayBuffer()));
      return out({ file, width: Number(r.headers.get("x-image-width")) || null, height: Number(r.headers.get("x-image-height")) || null });
    }
    case "trace": {
      const t = await api("pilot", "GET", `/runs/${encodeURIComponent(pos[0] ?? die("vall pilot trace <run id> [-o file.json]", 2))}/trace`);
      const file = str(p, "out");
      if (!file) return out(t);
      writeFileSync(file, JSON.stringify(t, null, 2));
      return out({ file, commands: t.commands.length, console: t.console.length, network: t.network.length });
    }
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
    case "hosted": {
      const sub = pos[0] ?? "list";
      if (sub === "list") { const r = await api<any>("pilot", "GET", "/hosted"); return out({ usage: r.usage, sessions: r.data.map((x: any) => ({ id: x.id, state: x.state, browserId: x.browserId, runId: x.runId, minutes: x.minutes, createdAt: x.createdAt })) }); }
      if (sub === "end") return out(await post(`/hosted/${encodeURIComponent(pos[1] ?? die("vall pilot hosted end <session id>", 2))}/end`, {}));
      if (sub !== "start") return die("vall pilot hosted [list] | start [--minutes N] [--wait] | end <id>", 2);
      let s = await post("/hosted", { minutes: num(str(p, "minutes"), "--minutes") });
      while (has(p, "wait") && ["queued", "starting"].includes(s.state)) { await Bun.sleep(2000); s = await api<any>("pilot", "GET", `/hosted/${s.id}`); }
      return out(s);
    }
    case "run-workflow": {
      const id = pos[0] ?? die("vall pilot run-workflow <workflow id>", 2);
      if (has(p, "hosted")) {
        const h = (await post(`/workflows/${encodeURIComponent(id)}/run`, { hosted: true, minutes: num(str(p, "minutes"), "--minutes"), inputs: runBody(p, "", undefined).inputs })).hosted;
        info(`hosted session ${h.id}: ${h.state}`);
        let s = h;
        while (!["ended", "failed"].includes(s.state)) { await Bun.sleep(3000); s = await api<any>("pilot", "GET", `/hosted/${h.id}`); }
        const r = s.runId ? await api<any>("pilot", "GET", `/runs/${s.runId}`) : null;
        out({ hostedSessionId: s.id, runId: s.runId, ok: r?.status === "done", result: r?.answer ?? s.reason });
        if (r?.status !== "done") process.exitCode = 1;
        return;
      }
      const r = await post(`/workflows/${encodeURIComponent(id)}/run`, runBody(p, await browser(), tabId));
      out({ runId: r.runId, ok: r.ok, result: r.answer });
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case "runs": return out(cut(await api("pilot", "GET", "/runs")).data.map((r: any) => ({ id: r.id, kind: r.kind, title: r.title, status: r.status, createdAt: r.createdAt })));
    case "run": return out(await api("pilot", "GET", `/runs/${encodeURIComponent(pos[0] ?? die("vall pilot run <run id>", 2))}`));
    case "console": case "network": {
      const q: Record<string, string | number | undefined> = { browserId: str(p, "browser"), limit: num(str(p, "limit"), "--limit") ?? 50 };
      if (cmd === "network") q.tabId = tabId;
      return out(cut(await api("pilot", "GET", `/logs/${cmd}`, { query: q }), "--limit N (up to 200)").data);
    }
    case "ask": {
      const prompt = pos.join(" ") || die('vall pilot ask "<task>"', 2);
      const mode = str(p, "mode") ?? "read";
      if (!["read", "approve", "auto"].includes(mode)) return die("--mode is read, approve or auto.", 2);
      const maxSteps = num(str(p, "max-steps"), "--max-steps"), asJson = has(p, "json");
      const { runId } = await api("pilot", "POST", "/agent/run", { body: { browserId: await browser(), tabId, prompt, mode, maxSteps, attachScreenshot: has(p, "screenshot") } });
      const tty = !!process.stdin.isTTY && !!process.stderr.isTTY, steps: unknown[] = [];
      for (let since = 0, asked = false; ;) {
        const e = await api("pilot", "GET", "/agent/events", { query: { runId, since } });
        since = e.cursor;
        for (const ev of e.events) {
          if (ev.type === "tool") { steps.push({ tool: ev.tool, args: ev.args, ok: ev.ok }); info(`${ev.ok ? "✓" : "✗"} ${ev.tool} ${ev.resultSummary ?? ""}`); }
          if (ev.type === "awaiting_approval") {
            const what = (ev.pendingActions ?? []).map((a: any) => `${a.name} ${JSON.stringify(a.args)}`).join(", ");
            if (tty) {
              const rl = createInterface({ input: process.stdin, output: process.stderr });
              const yes = /^y(es)?$/i.test((await rl.question(`Pilot wants to: ${what}\nApprove? [y/N] `)).trim());
              rl.close();
              await api("pilot", "POST", "/agent/approve", { body: { runId, approve: yes } });
            } else if (!asked) { asked = true; info(`needs approval (${what}) in the web UI or the side panel: ${appUrl("pilot")}/agent?run=${runId}`); }
          }
          if (ev.type === "done") return out(asJson ? { runId, status: "done", answer: ev.answer, steps, usage: e.usage, model: e.model } : ev.answer);
          if (ev.type === "error") return die(`${ev.code}: ${ev.message}`);
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    case "prompts": return out((await api("pilot", "GET", "/prompts")).data.map((x: any) => ({ name: x.name, text: x.text })));
    case "prompt": {
      const [sub, name, ...text] = pos;
      if (sub === "save") return out(await api("pilot", "POST", "/prompts", { body: { name: name ?? die('vall pilot prompt save <name> "<text>"', 2), text: text.join(" ") || die('vall pilot prompt save <name> "<text>"', 2) } }));
      if (sub === "rm") return out(await api("pilot", "DELETE", `/prompts/${encodeURIComponent(name ?? die("vall pilot prompt rm <name>", 2))}`));
      return die("vall pilot prompt save|rm …", 2);
    }
    case "schedules": return out((await api("pilot", "GET", "/schedules")).data.map((x: any) => ({ id: x.id, name: x.name, kind: x.kind, schedule: x.schedule, timezone: x.timezone,
      enabled: x.enabled, lastStatus: x.lastStatus, lastRunId: x.lastRunId })));
    case "schedule": {
      const [sub, id] = pos;
      if (sub === "add") {
        const name = str(p, "name") ?? die("--name is required.", 2), cron = str(p, "cron") ?? die('--cron "<expr>" is required, e.g. --cron "0 9 * * 1-5".', 2);
        const wf = str(p, "workflow"), prompt = str(p, "prompt");
        if (!wf === !prompt) return die("Pass --prompt or --workflow (one of them).", 2);
        const mode = str(p, "mode") ?? "read";
        if (!["read", "auto"].includes(mode)) return die("--mode is read or auto (scheduled runs can't wait for approval).", 2);
        return out(await api("pilot", "POST", "/schedules", { body: { name, schedule: cron, browserId: await browser(), kind: wf ? "workflow" : "agent", prompt, workflowId: wf, mode, startUrl: str(p, "url"), timezone: str(p, "tz") } }));
      }
      const sid = encodeURIComponent(id ?? die(`vall pilot schedule ${sub ?? "pause|resume|run|rm"} <schedule id>`, 2));
      if (sub === "pause" || sub === "resume") return out(await api("pilot", "PATCH", `/schedules/${sid}`, { body: { enabled: sub === "resume" } }));
      if (sub === "run") return out(await api("pilot", "POST", `/schedules/${sid}/run`));
      if (sub === "rm") return out(await api("pilot", "DELETE", `/schedules/${sid}`));
      return die("vall pilot schedule add|pause|resume|run|rm …", 2);
    }
    default: return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
  }
}
